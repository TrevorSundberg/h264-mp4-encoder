// The backend that uses the browser's own encoder. Its files differ between browsers and machines,
// so these tests decode them with ffmpeg and look at the pictures.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode, hasFfmpeg, pixelAt, probe, psnr, save } from "../support/ffmpeg.mjs";
import { COLORS, stripeAt, stripes, yuvToRgb } from "../support/frames.mjs";
import { audioTrack, nalUnits, videoTrack } from "../support/mp4.mjs";

const bytes = base64 => new Uint8Array(Buffer.from(base64, "base64"));

/** Defines `numbered(i)` in the page: an I420 frame that shows its number as 8 black or white blocks. */
const definePage = () => {
  window.settles = promise => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The promise never settled")), 40000); });
    return Promise.race([promise, late]).finally(() => clearTimeout(timer));
  };
  window.numbered = (i, width = 320, height = 180) => {
    const pixels = width * height;
    const data = new Uint8Array(pixels + 2 * Math.ceil(width / 2) * Math.ceil(height / 2)).fill(128, pixels);
    for (let y = 0; y < height; ++y) {
      for (let x = 0; x < width; ++x) data[y * width + x] = y < 32 ? ((i >> Math.min(7, Math.floor(x / (width / 8)))) & 1 ? 235 : 16) : 60 + (((x >> 3) + (y >> 3) + i) % 8) * 12;
    }
    return data;
  };
  /** Encodes numbered frames. Returns { file, backends } or { error }. */
  window.encodeNumbered = async ({ frames = 45, each = () => {}, durations = [], stream = false, wait = true, ...settings }) => {
    const { width = 320, height = 180 } = settings;
    const pieces = [];
    let encoder;
    try {
      encoder = await settles(HME.createH264MP4WorkerEncoder({ width, height, backend: "webcodecs", ...settings, ...(stream && { onData: piece => pieces.push(piece) }) }));
      const backends = [encoder.backend];
      const pending = [];
      for (let i = 0; i < frames; ++i) {
        each(encoder, i);
        const added = encoder.addFrame({ data: numbered(i, width, height), format: "i420" }, { duration: durations[i] });
        pending.push(added);
        if (wait) await settles(added);
      }
      await settles(Promise.all(pending));
      const rest = await settles(encoder.finalize());
      backends.push(encoder.backend);
      return { file: toBase64(stream ? new Uint8Array(await new Blob(pieces).arrayBuffer()) : rest), pieces: pieces.length, rest: rest.length, backends, workers: encoder.workers };
    } catch (error) {
      return { error: `${error.name}: ${error.message}` };
    } finally {
      encoder?.delete();
    }
  };
};

/** The numbers that the frames of a file show. ffmpeg must not print a single warning. */
const numbersIn = (file, width = 320, height = 180) => decode(save(file), width, height).map(frame => {
  let number = 0;
  for (let bit = 0; bit < 8; ++bit) number |= Number(pixelAt(frame, width, height, Math.floor((bit + 0.5) * (width / 8)), 16)[0] > 128) << bit;
  return number;
});
const upTo = count => Array.from({ length: count }, (_, i) => i);
const keysOf = file => videoTrack(file).samples.flatMap(({ isKey }, i) => (isKey ? [i] : []));
/** The key frame with which another encoder took over: from there on, the parameter sets differ from those of the first. */
const switchOf = file => {
  const { samples } = videoTrack(file);
  const setsOf = i => nalUnits(samples[i].data).filter(({ type }) => type === 7).map(({ data }) => Buffer.from(data).toString("hex")).join();
  return keysOf(file).find(key => setsOf(key) !== setsOf(0));
};

export function webCodecsTests(name, pageTest, isSoftware) {
  /** A test that is skipped, with the reason, where there is no such encoder. */
  const encoderTest = (title, run, only) => pageTest(title, async (page, t) => {
    if (!hasFfmpeg) return t.skip("ffmpeg and ffprobe are not on the PATH");
    await page.evaluate(definePage);
    const reason = await page.evaluate(async only => {
      const { error } = await encodeNumbered({ frames: 1, ...(only && { worker: `/page/broken-worker.js?only=${only}` }) });
      return error;
    }, only);
    if (reason) return t.skip(`no ${only ? only.slice(7) : "WebCodecs"} encoder: ${reason.replace(/^Error: | Use the backend.*/g, "")}`);
    await run(page, t);
  });

  describe("WebCodecs", () => {
    pageTest("without an encoder, the error says what to do", async (page, t) => {
      const messages = await page.evaluate(async () => {
        const messageOf = settings => HME.createH264MP4WorkerEncoder({ width: 320, height: 180, backend: "webcodecs", ...settings }).then(encoder => { encoder.delete(); return "created"; }, error => error.message);
        if (typeof VideoEncoder === "undefined") return [await messageOf()];
        return [await messageOf({ width: 8176, height: 64 }), await messageOf({ worker: "/page/broken-worker.js?only=neither" })];
      });
      if (messages.length === 1) assert.match(messages[0], /^There is no WebCodecs VideoEncoder here.* Use the backend "auto" or "wasm" instead\.$/);
      else for (const [i, size] of ["8176x64", "320x180"].entries()) {
        if (messages[i] === "created") t.diagnostic(`${size} is supported`);
        else assert.equal(messages[i], `This browser has no usable WebCodecs encoder for H.264 at ${size}. Use the backend "auto" or "wasm" instead.`);
      }
      assert.notEqual(messages.at(-1), "created");
    });

    for (const only of ["prefer-hardware", "prefer-software"]) {
      for (const [width, height] of [[1280, 720], [640, 360]]) {
        encoderTest(`${only.slice(7)}: colors and labels at ${width}x${height}`, async (page, t) => {
          const wrong = [];
          let largest = 0;
          for (const colorSpace of ["bt709", "bt601"]) {
            const raw = stripes(width, height, "i420", colorSpace);
            const files = await page.evaluate(async ({ width, height, colorSpace, colors, i420, worker }) => {
              const colorAt = x => colors[Math.min(colors.length - 1, Math.floor((x * colors.length) / width))];
              const draw = (type, canvas) => {
                const context = canvas.getContext(type);
                if (!context) return;
                for (let x = 0; x < width; ++x) {
                  if (type === "2d") {
                    context.fillStyle = `rgb(${colorAt(x)})`;
                    context.fillRect(x, 0, 1, height);
                  } else {
                    context.enable(context.SCISSOR_TEST);
                    context.scissor(x, 0, 1, height);
                    context.clearColor(...colorAt(x).map(value => value / 255), 1);
                    context.clear(context.COLOR_BUFFER_BIT);
                  }
                }
                return canvas;
              };
              const canvases = Object.fromEntries(["2d", "webgl"].map(type => [type, createCanvas("dom", width, height)]));
              const pixels = new Uint8ClampedArray(width * height * 4);
              for (let i = 0; i < width * height; ++i) pixels.set([...colorAt(i % width), 255], i * 4);
              const image = new ImageData(pixels, width, height);
              const bitmap = await createImageBitmap(image);
              const sources = {
                "2d canvas": () => draw("2d", canvases["2d"]),
                "webgl canvas": () => draw("webgl", canvases.webgl),
                "raw rgba": () => ({ data: pixels, format: "rgba" }),
                "raw i420": () => ({ data: Uint8Array.from(atob(i420), character => character.charCodeAt(0)), format: "i420" }),
                ImageData: () => image,
                ImageBitmap: () => bitmap,
              };
              const result = {};
              for (const [title, source] of Object.entries(sources)) {
                if (!source()) continue;
                result[title] = toBase64(await encodeWorker(encoder => encoder.addFrame(source()), { width, height, frames: 3, colorSpace, backend: "webcodecs", worker, quantizationParameter: 20 }));
              }
              return result;
            }, { width, height, colorSpace, colors: COLORS, i420: Buffer.from(raw).toString("base64"), worker: `/page/broken-worker.js?only=${only}` });
            assert.ok(Object.keys(files).length >= 5);
            for (const [title, file] of Object.entries(files)) {
              const path = save(bytes(file));
              const [stream] = probe(path).streams;
              assert.deepEqual([stream.color_space, stream.color_range, stream.has_b_frames], [colorSpace === "bt709" ? "bt709" : "smpte170m", "tv", 0], title);
              const frame = decode(path, width, height).at(-1);
              COLORS.forEach((_, i) => {
                const x = Math.floor(((i + 0.5) * width) / COLORS.length);
                const color = stripeAt(x, width);
                const actual = yuvToRgb(pixelAt(frame, width, height, x, height / 2), colorSpace);
                const error = Math.max(...actual.map((value, channel) => Math.abs(value - color[channel])));
                largest = Math.max(largest, error);
                if (error > 4) wrong.push(`${colorSpace}, ${title}: ${color} became ${actual.map(Math.round)}`);
              });
            }
          }
          t.diagnostic(`largest error ${largest.toFixed(1)} of 255`);
          assert.deepEqual(wrong, []);
        }, only);
      }
    }

    for (const only of ["prefer-hardware", "prefer-software"]) {
      encoderTest(`${only.slice(7)}: the last column and row of an odd size are repeated`, async (page, t) => {
        for (const [width, height] of [[641, 361], [640, 361], [641, 360]]) {
          const { file, luma, error } = await page.evaluate(async ({ worker, ...settings }) => ({
            ...await encodeNumbered({ ...settings, worker, frames: 6, quantizationParameter: 20 }), luma: toBase64(numbered(5, settings.width, settings.height)),
          }), { width, height, worker: `/page/broken-worker.js?only=${only}` });
          assert.equal(error, undefined);
          const [columns, rows] = [width + (width % 2), height + (height % 2)];
          const path = save(bytes(file));
          const [stream] = probe(path).streams;
          assert.deepEqual([stream.width, stream.height], [columns, rows]);
          const source = bytes(luma);
          const expected = Uint8Array.from({ length: columns * rows }, (_, i) => source[Math.min(Math.floor(i / columns), height - 1) * width + Math.min(i % columns, width - 1)]);
          const last = decode(path, columns, rows).at(-1).subarray(0, columns * rows);
          // The edges alone, too, which are too small a part to change the first number.
          const edgesOf = image => image.filter((_, i) => i % columns >= columns - 2 || i >= columns * (rows - 2));
          const [all, edges] = [psnr(last, expected), psnr(edgesOf(last), edgesOf(expected))];
          t.diagnostic(`${width}x${height}: ${all.toFixed(1)} dB, at the edges ${edges.toFixed(1)} dB`);
          assert.ok(all > 30 && edges > 28, `${width}x${height}: ${all} dB, at the edges ${edges} dB`);
        }
      }, only);
    }

    encoderTest("frames keep their order, and sources are captured before addFrame returns", async page => {
      const files = await page.evaluate(async () => {
        const [width, height] = [320, 180];
        const canvas = createCanvas("dom");
        const context = canvas.getContext("2d");
        const show = i => {
          context.fillStyle = "#456";
          context.fillRect(0, 0, width, height);
          for (let bit = 0; bit < 8; ++bit) {
            context.fillStyle = (i >> bit) & 1 ? "#fff" : "#000";
            context.fillRect(bit * 40, 0, 40, 32);
          }
        };
        const encode = async (add, settings) => {
          const pending = [];
          const file = await encodeWorker((encoder, i) => { pending.push(add(encoder, i)); }, { frames: 60, backend: "webcodecs", groupOfPictures: 20, ...settings });
          await Promise.all(pending);
          return toBase64(file);
        };
        const buffer = numbered(0);
        return {
          canvas: await encode((encoder, i) => { show(i); const added = encoder.addFrame(canvas); show(255); return added; }),
          VideoFrame: await encode((encoder, i) => { show(i); const frame = new VideoFrame(canvas, { timestamp: 0 }); const added = encoder.addFrame(frame); frame.close(); show(255); return added; }),
          "raw data": await encode((encoder, i) => { buffer.set(numbered(i)); const added = encoder.addFrame({ data: buffer, format: "i420" }); buffer.fill(255); return added; }),
          transferred: await encode((encoder, i) => encoder.addFrame({ data: numbered(i), format: "i420", transfer: true })),
        };
      });
      for (const [title, file] of Object.entries(files)) assert.deepEqual(numbersIn(bytes(file)), upTo(60), title);
    });

    encoderTest("groups, durations and a frame rate that changes at the end", async page => {
      const run = settings => page.evaluate(settings => encodeNumbered({ ...settings, each: settings.finalRate ? (encoder, i) => { if (i === 44) encoder.frameRate = settings.finalRate; } : undefined }), settings);
      for (const settings of [{ kbps: 800 }, {}]) {
        const { file, backends, workers, error } = await run({ ...settings, groupOfPictures: 10, finalRate: 25, durations: [undefined, 0.5, 0.25] });
        assert.equal(error, undefined);
        assert.deepEqual([backends, workers], [["webcodecs", "webcodecs"], 1]);
        const { samples, timescale } = videoTrack(bytes(file));
        assert.deepEqual(samples.slice(0, 5).map(({ duration }) => duration / timescale), [0.04, 0.5, 0.25, 0.04, 0.04]);
        const keys = keysOf(bytes(file));
        assert.ok([0, 10, 20, 30, 40].every(key => keys.includes(key)), `key frames ${keys}`);
        assert.deepEqual(numbersIn(bytes(file)), upTo(45));
        // Nothing but slices: the parameter sets are in the header.
        for (const { data, isKey } of samples) assert.ok(nalUnits(data).every(({ type }) => type === (isKey ? 5 : 1)));
      }
      const single = await run({ groupOfPictures: 0 });
      assert.equal(keysOf(bytes(single.file))[0], 0);
      assert.deepEqual(numbersIn(bytes(single.file)), upTo(45));
    });

    encoderTest("settings that change halfway", async page => {
      const change = (settings, changes) => page.evaluate(({ settings, changes }) => encodeNumbered({ ...settings, each: (encoder, i) => Object.assign(encoder, changes[i]) }), { settings, changes });
      for (const [settings, changes] of [
        [{ kbps: 500 }, { 15: { kbps: 2000 }, 30: { kbps: 300, frameRate: 60 } }],
        [{ kbps: 500, groupOfPictures: 0 }, { 15: { kbps: 2000 } }],
        [{}, { 15: { quantizationParameter: 45 }, 25: { kbps: 700 }, 40: { kbps: 0 } }],
      ]) {
        const { file, error } = await change(settings, changes);
        assert.equal(error, undefined);
        assert.deepEqual(numbersIn(bytes(file)), upTo(45), JSON.stringify(settings));
      }
      const messages = await page.evaluate(async () => {
        const encoder = await HME.createH264MP4WorkerEncoder({ width: 320, height: 180, backend: "webcodecs" });
        const messageOf = async use => { try { await settles(use()); return "accepted"; } catch (error) { return error.message; } };
        const frame = { data: numbered(0), format: "i420" };
        const result = [];
        for (const [name, value] of [["kbps", -1], ["speed", 11], ["quantizationParameter", 9], ["frameRate", 0]]) {
          const good = encoder[name];
          encoder[name] = value;
          result.push(await messageOf(() => encoder.addFrame(frame)));
          encoder[name] = good;
        }
        result.push(await messageOf(() => encoder.addFrame({ data: new Uint8Array(3), format: "i420" })), await messageOf(() => encoder.addFrame(frame)), await messageOf(() => encoder.finalize()), await messageOf(() => encoder.addFrame(frame)));
        encoder.delete();
        return result;
      });
      assert.deepEqual(messages, [
        "kbps must be an integer from 0 to 2147483647, not -1", "speed must be an integer from 0 to 10, not 11", "quantizationParameter must be an integer from 10 to 51, not 9",
        "frameRate must be greater than 0, not 0", "A 320x180 i420 frame has 86400 bytes, not 3", "accepted", "accepted", "The video is already finished",
      ]);
    });

    encoderTest("sizes that are not multiples of 16", async (page, t) => {
      for (const [width, height] of [[322, 182], [1000, 562], [398, 214]]) {
        const { file, error } = await page.evaluate(settings => encodeNumbered(settings), { width, height, frames: 20 });
        if (error) { t.diagnostic(`${width}x${height}: ${error}`); assert.match(error, /no usable WebCodecs encoder/); continue; }
        assert.deepEqual(numbersIn(bytes(file), width, height), upTo(20), `${width}x${height}`);
      }
    });

    encoderTest("onData, with audio", async page => {
      const result = await page.evaluate(async () => {
        const audio = [];
        return { ...(await encodeNumbered({
          stream: true,
          groupOfPictures: 10,
          each(encoder, i) {
            if (!i) encoder.addAudioTrack({ codec: "aac", sampleRate: 48000, numberOfChannels: 2 });
            if (i < 40) encoder.addAudioChunk(new Uint8Array(20).fill(i + 1));
            audio.push(i);
          },
        })) };
      });
      assert.equal(result.error, undefined);
      assert.ok(result.pieces >= 6, `${result.pieces} pieces`); // A header and at least five groups.
      assert.equal(result.rest, 0);
      const file = bytes(result.file);
      assert.equal(videoTrack(file).samples.length, 45);
      assert.deepEqual(audioTrack(file).samples.map(({ data }) => data[0]), upTo(40).map(i => i + 1));
    });

    encoderTest("a tiny queue never blocks, also if the encoder holds frames back", async page => {
      for (const maxQueuedFrames of [0, 1, 2]) {
        const { file, error } = await page.evaluate(settings => encodeNumbered(settings), { maxQueuedFrames, groupOfPictures: 0 });
        assert.equal(error, undefined);
        assert.deepEqual(numbersIn(bytes(file)), upTo(45));
      }
    });

    encoderTest("delete halfway and a throwing onData reject everything that is pending", async page => {
      const results = await page.evaluate(async () => {
        const run = async (settings, use) => {
          const encoder = await HME.createH264MP4WorkerEncoder({ width: 320, height: 180, backend: "webcodecs", groupOfPictures: 5, ...settings });
          const pending = Array.from({ length: 60 }, (_, i) => encoder.addFrame({ data: numbered(i), format: "i420" }));
          pending.push(encoder.finalize());
          use?.(encoder);
          const [last] = (await settles(Promise.allSettled(pending))).slice(-1);
          encoder.delete();
          return last.reason?.message;
        };
        return [await run({}, encoder => encoder.delete()), await run({ onData() { throw new Error("disk full"); } })];
      });
      assert.deepEqual(results, ["The encoder was deleted", "disk full"]);
    });

    encoderTest("semi-transparent canvases are blended with black", async page => {
      const file = await page.evaluate(async () => {
        const canvas = createCanvas("dom");
        const context = canvas.getContext("2d");
        return toBase64(await encodeWorker(encoder => {
          context.clearRect(0, 0, 320, 180);
          [0, 0.25, 0.5, 1].forEach((alpha, i) => { context.fillStyle = `rgba(228, 62, 62, ${alpha})`; context.fillRect(i * 80, 0, 80, 180); });
          return encoder.addFrame(canvas);
        }, { frames: 2, backend: "webcodecs" }));
      });
      const frame = decode(save(bytes(file)), 320, 180).at(-1);
      [0, 0.25, 0.5, 1].forEach((alpha, i) => {
        const actual = yuvToRgb(pixelAt(frame, 320, 180, i * 80 + 40, 90), "bt709");
        assert.ok([228, 62, 62].every((value, channel) => Math.abs(value * alpha - actual[channel]) <= 5), `alpha ${alpha} became ${actual.map(Math.round)}`);
      });
    });

    describe("an encoder that fails", () => {
      /** [fault, frame, settings, what "webcodecs" says] */
      const FAULTS = [
        ["error", 33, {}, "EncodingError: The GPU process crashed"],
        ["error", 0, {}, "EncodingError: The GPU process crashed"],
        ["error", 20, { stream: true, wait: false }, "EncodingError: The GPU process crashed"],
        ["throw", 27, { kbps: 900 }, "TypeError: The frame is refused"],
        ["swap", 25, { stream: true }, "Error: The browser's encoder reordered or dropped frames"],
        ["drop", 25, { groupOfPictures: 0 }, "Error: The browser's encoder reordered or dropped frames"],
        ["drop", 44, {}, "Error: The browser's encoder dropped frames"],
      ];
      for (const [fault, at, settings, message] of FAULTS) {
        encoderTest(`${fault} at frame ${at}${settings.stream ? ", with onData" : ""}`, async page => {
          // Firefox, WebKit and encoders in software cannot hold the quality constant, so "auto" would not use them without a bitrate.
          const run = (backend, slow) => page.evaluate(settings => encodeNumbered(settings), { groupOfPictures: 20, kbps: name === "firefox" || name === "webkit" || isSoftware ? 900 : 0, ...settings, backend, worker: `/page/broken-worker.js?${slow}fault=${fault}&at=${at}` });
          assert.equal((await run("webcodecs", "")).error, message);
          // "auto" may use our encoder in the first attempt, while the browser looks for its hardware.
          let result;
          for (let attempt = 0; attempt < 5; ++attempt) {
            result = await run("auto", "slow&");
            assert.equal(result.error, undefined);
            if (result.backends[0] === "webcodecs") break;
            await new Promise(resolve => setTimeout(resolve, 1000));
          }
          assert.deepEqual(result.backends, ["webcodecs", "wasm"]);
          assert.deepEqual((await run("auto", "slow&")).backends, ["wasm", "wasm"], "the next video must not use the broken encoder again");
          const file = bytes(result.file);
          assert.deepEqual(numbersIn(file), upTo(45));
          // Ours continues with a key frame at the first missing frame, which the encoder may still have held.
          const switched = switchOf(file);
          // Firefox on Linux holds all of them until the end, and then the whole video is ours.
          if (at && !(name === "firefox" && switched === undefined)) assert.ok(switched > 0 && switched <= at, `switched at ${switched}, key frames ${keysOf(file)}`);
          else assert.equal(switched, undefined);
          // After the switch and then before it, which needs the first parameter sets again. WebKit
          // on Linux plays all fragments, but seeks only in the first ones.
          const shown = name === "webkit" && settings.stream ? [3] : [Math.min(44, at + 5), 3];
          const played = await page.evaluate(async ({ file, shown }) => {
            const data = Uint8Array.from(atob(file), character => character.charCodeAt(0));
            const points = Array.from({ length: 8 }, (_, bit) => [bit * 40 + 20, 16]);
            const results = [];
            for (const frame of shown) results.push(await playBack(data, { width: 320, height: 180, time: (frame + 0.5) / 30, points }));
            return results;
          }, { file: result.file, shown });
          for (const [i, { error, pixels }] of played.entries()) {
            assert.equal(error, undefined);
            assert.equal(pixels.reduce((number, [red], bit) => number | (Number(red > 128) << bit), 0), shown[i], "the frame that a <video> shows");
          }
        });
      }

      encoderTest("one that stops responding does not hang", async page => {
        const { error } = await page.evaluate(() => encodeNumbered({ worker: "/page/broken-worker.js?fault=mute&at=12" }));
        assert.match(error, /^Error: The browser's encoder (stopped responding|dropped frames)$/);
      });
    });

    pageTest('"auto" encodes whatever ours can', async (page, t) => {
      if (!hasFfmpeg) return t.skip("ffmpeg and ffprobe are not on the PATH");
      await page.evaluate(definePage);
      for (const settings of [{ width: 2, height: 2 }, { width: 8176, height: 32 }, { width: 640, height: 360, kbps: 1000 }, { width: 640, height: 360 }]) {
        const { error, backends, file } = await page.evaluate(async settings => {
          const frame = { data: new Uint8Array(settings.width * settings.height * 1.5).fill(90), format: "i420" };
          try {
            const encoder = await settles(HME.createH264MP4WorkerEncoder({ backend: "auto", ...settings }));
            for (let i = 0; i < 5; ++i) await settles(encoder.addFrame(frame));
            const file = await settles(encoder.finalize());
            encoder.delete();
            return { backends: encoder.backend, file: toBase64(file) };
          } catch (error) { return { error: String(error) }; }
        }, settings);
        assert.equal(error, undefined);
        t.diagnostic(`${JSON.stringify(settings)}: ${backends}`);
        assert.equal(decode(save(bytes(file)), settings.width, settings.height).length, 5);
      }
    });
  });
}
