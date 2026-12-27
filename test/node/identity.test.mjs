// The worker encoder must produce the same bytes as the synchronous one, however the work is split.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { noise, patterns } from "../support/frames.mjs";
import { videoTrack } from "../support/mp4.mjs";
import { HME } from "../support/package.mjs";

const [width, height] = [128, 96];
const frames = patterns(width, height, 50);

/** `change(encoder, i)` runs before frame i. */
async function sync(settings, change = () => {}, sources = frames.map(data => ({ data, format: "rgba" }))) {
  const encoder = Object.assign(await HME.createH264MP4Encoder(), { width, height }, settings);
  encoder.initialize();
  sources.forEach(({ data, format }, i) => {
    change(encoder, i);
    encoder.addFrame(data, format);
  });
  const file = encoder.finalize();
  encoder.delete();
  return file;
}
async function parallel(settings, change = () => {}, sources = frames.map(data => ({ data, format: "rgba" }))) {
  const encoder = await HME.createH264MP4WorkerEncoder({ width, height, ...settings });
  for (const [i, source] of sources.entries()) {
    change(encoder, i);
    await encoder.addFrame(source);
  }
  const file = await encoder.finalize();
  encoder.delete();
  return file;
}
/** Faster than deepEqual, and does not print megabytes when it fails. */
const assertSame = (actual, expected) => assert.equal(Buffer.compare(actual, expected), 0, `${actual.length} and ${expected.length} bytes, which differ`);

for (const groupOfPictures of [1, 7, 20, 0]) {
  describe(`groups of ${groupOfPictures}`, () => {
    for (const workers of [1, 2, 3, 8]) {
      test(`${workers} workers`, async () => assertSame(await parallel({ groupOfPictures, workers }), await sync({ groupOfPictures })));
    }
  });
}

describe("3 workers, groups of 7", () => {
  const base = { groupOfPictures: 7 };
  const cases = {
    denoising: [{ temporalDenoise: true }],
    // The filter is off above speed 1. Turning it on in the middle of a group must not bring back old frames.
    "denoising, with speeds that change": [{ temporalDenoise: true }, (encoder, i) => { encoder.speed = i % 7 < 3 && i > 6 ? 2 : 0; }],
    slices: [{ desiredNaluBytes: 300, quantizationParameter: 15 }],
    "BT.601": [{ colorSpace: "bt601" }],
    "speed 10": [{ speed: 10 }],
    "settings that change between frames": [{}, (encoder, i) => {
      encoder.speed = [0, 2, 8, 10][i % 4];
      encoder.quantizationParameter = 20 + (i % 20);
      encoder.frameRate = i > 35 ? 15 : 30;
    }],
  };
  for (const [name, [settings, change]] of Object.entries(cases)) {
    test(name, async () => assertSame(await parallel({ ...base, ...settings, workers: 3 }, change), await sync({ ...base, ...settings }, change)));
  }

  test("pixel formats that change between frames", async () => {
    const planar = (width * height * 3) / 2;
    const sources = frames.map((data, i) => (i % 3 ? { data: data.subarray(0, planar), format: i % 3 === 1 ? "i420" : "nv12" } : { data, format: "bgra" }));
    assertSame(await parallel({ ...base, workers: 3 }, undefined, sources), await sync(base, undefined, sources));
  });
});

// Rate control learns from every frame before, which separate workers cannot see. One worker can.
test("a target bitrate is identical with 1 worker", async () => {
  const change = (encoder, i) => { encoder.kbps = i > 30 ? 300 : i > 10 ? 600 : 0; };
  assertSame(await parallel({ groupOfPictures: 7, workers: 1 }, change), await sync({ groupOfPictures: 7 }, change));
});

test("a target bitrate is met with any number of workers", async () => {
  const [seconds, kbps] = [5, 800];
  const sources = patterns(width * 2, height * 2, seconds * 30).map(data => ({ data, format: "rgba" }));
  for (const workers of [1, 2, 8]) {
    const file = await parallel({ width: width * 2, height: height * 2, kbps, workers }, undefined, sources);
    const actual = (file.length * 8) / 1000 / seconds;
    assert.ok(actual > kbps * 0.75 && actual < kbps * 1.25, `${workers} workers: ${actual.toFixed(0)} instead of ${kbps} kbps`);
  }
});

// A short clip leaves rate control no time to learn slowly, and every worker starts from nothing.
describe("a target bitrate is met within a second", () => {
  const [w, h, kbps] = [320, 240, 2000];
  const grain = (frame, i) => frame.map((value, at) => Math.min(255, Math.max(0, value + (noiseAt(i)[at] % 5) - 2)));
  const noises = [];
  const noiseAt = i => (noises[i] ??= noise(w * h * 4, i + 1));
  const contents = {
    "a little grain": [20, 0.05, count => patterns(w, h, count).map(grain)],
    "nothing but noise": [60, 0.25, count => Array.from({ length: count }, (_, i) => noiseAt(i))],
  };
  for (const [name, [count, tolerance, make]] of Object.entries(contents)) {
    test(name, async () => {
      const sources = make(count).map(data => ({ data, format: "rgba" }));
      for (const speed of [0, 5, 10]) {
        for (const workers of [0, 3]) {
          const settings = { width: w, height: h, kbps, speed };
          const file = workers ? await parallel({ ...settings, workers }, undefined, sources) : await sync(settings, undefined, sources);
          const actual = (file.length * 8) / 1000 / (count / 30);
          assert.ok(Math.abs(actual / kbps - 1) < tolerance, `speed ${speed}, ${workers || "no"} workers: ${actual.toFixed(0)} instead of ${kbps} kbps`);
        }
      }
    });
  }
});

test("addFrame without await keeps the order", async () => {
  for (const maxQueuedFrames of [undefined, 1]) {
    const encoder = await HME.createH264MP4WorkerEncoder({ width, height, workers: 3, groupOfPictures: 4, maxQueuedFrames });
    const added = frames.map(data => encoder.addFrame({ data, format: "rgba" }));
    const file = await encoder.finalize();
    await Promise.all(added);
    encoder.delete();
    assert.equal(videoTrack(file).samples.length, 50);
    assertSame(file, await sync({ groupOfPictures: 4 }));
  }
});

test("the caller may overwrite its buffer as soon as addFrame returns", async () => {
  const encoder = await HME.createH264MP4WorkerEncoder({ width, height, workers: 2 });
  const buffer = new Uint8Array(width * height * 4);
  const added = frames.map(frame => {
    buffer.set(frame);
    const promise = encoder.addFrame({ data: buffer, format: "rgba" });
    buffer.fill(0);
    return promise;
  });
  await Promise.all(added);
  assertSame(await encoder.finalize(), await sync({}));
  encoder.delete();
});
