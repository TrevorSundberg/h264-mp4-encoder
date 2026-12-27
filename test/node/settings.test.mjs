// Properties, their limits, and every error message, for both encoders.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { pattern, solid } from "../support/frames.mjs";
import { videoTrack } from "../support/mp4.mjs";
import { HME, require, resolveUrl } from "../support/package.mjs";

const DEFAULTS = {
  width: 0, height: 0, frameRate: 30, kbps: 0, speed: 0, quantizationParameter: 33, groupOfPictures: 20,
  temporalDenoise: false, desiredNaluBytes: 0, colorSpace: "bt709", onData: null, outputFilename: "output.mp4", debug: false,
};
const LOCKED = ["width", "height", "groupOfPictures", "temporalDenoise", "desiredNaluBytes", "colorSpace", "onData"];

/** Settings that both encoders must refuse, and what they must say. */
const INVALID = [
  [{ width: 63 }, "width must be a multiple of 2, not 63"],
  [{ height: 63 }, "height must be a multiple of 2, not 63"],
  [{ width: 0 }, "width must be an integer from 2 to 8176, not 0"],
  [{ height: 8178 }, "height must be an integer from 2 to 8176, not 8178"],
  [{ width: "64" }, "width must be an integer from 2 to 8176, not 64"],
  [{ width: NaN }, "width must be an integer from 2 to 8176, not NaN"],
  [{ speed: 11 }, "speed must be an integer from 0 to 10, not 11"],
  [{ speed: -1 }, "speed must be an integer from 0 to 10, not -1"],
  [{ quantizationParameter: 9 }, "quantizationParameter must be an integer from 10 to 51, not 9"],
  [{ quantizationParameter: 52 }, "quantizationParameter must be an integer from 10 to 51, not 52"],
  [{ kbps: -1 }, "kbps must be an integer from 0 to 2147483647, not -1"],
  [{ kbps: Infinity }, "kbps must be an integer from 0 to 2147483647, not Infinity"],
  [{ frameRate: 0 }, "frameRate must be greater than 0, not 0"],
  [{ frameRate: -30 }, "frameRate must be greater than 0, not -30"],
  [{ frameRate: NaN }, "frameRate must be greater than 0, not NaN"],
  [{ frameRate: Infinity }, "frameRate must be greater than 0, not Infinity"],
  [{ groupOfPictures: -1 }, "groupOfPictures must be an integer from 0 to 2147483647, not -1"],
  [{ desiredNaluBytes: -1 }, "desiredNaluBytes must be an integer from 0 to 2147483647, not -1"],
  [{ colorSpace: "srgb" }, 'colorSpace must be "bt709" or "bt601", not srgb'],
];

const create = async (settings = {}) => Object.assign(await HME.createH264MP4Encoder(), { width: 64, height: 48 }, settings);
const start = async settings => {
  const encoder = await create(settings);
  encoder.initialize();
  return encoder;
};

describe("synchronous encoder", () => {
  test("defaults", async () => {
    const encoder = await HME.createH264MP4Encoder();
    for (const [name, value] of Object.entries(DEFAULTS)) assert.strictEqual(encoder[name], value, name);
    // So that { ...encoder } and Object.assign see them, as they did in version 1.
    for (const name of Object.keys(DEFAULTS)) assert.ok(Object.keys(encoder).includes(name), name);
  });

  for (const [settings, message] of INVALID) {
    test(`initialize with ${JSON.stringify(settings)}`, async () => {
      const encoder = await create(settings);
      assert.throws(() => encoder.initialize(), { name: "RangeError", message });
      // The mistake can be corrected.
      Object.assign(encoder, { ...DEFAULTS, width: 64, height: 48 });
      encoder.initialize();
      encoder.addFrameRgba(pattern(64, 48, 0));
      assert.equal(videoTrack(encoder.finalize()).samples.length, 1);
      encoder.delete();
    });
  }

  test("fractions are rounded down and any bitrate is accepted, as in version 1", async () => {
    const encode = settings => start(settings).then(encoder => {
      for (let i = 0; i < 5; ++i) encoder.addFrameRgba(pattern(64, 48, i));
      const file = encoder.finalize();
      encoder.delete();
      return file;
    });
    const settings = { width: 64.9, height: 48.5, speed: 2.9, quantizationParameter: 22.4, groupOfPictures: 3.5, desiredNaluBytes: 300.5 };
    const rounded = Object.fromEntries(Object.entries(settings).map(([name, value]) => [name, Math.floor(value)]));
    const encoder = await create(settings);
    for (const [name, value] of Object.entries(rounded)) assert.equal(encoder[name], value, name);
    encoder.delete();
    assert.deepEqual(await encode(settings), await encode(rounded));
    assert.deepEqual(await encode({ kbps: 1234.5 }), await encode({ kbps: 1234 }));
    assert.deepEqual(await encode({ kbps: 900000 }), await encode({ kbps: 800000 }));
  });

  test("rate settings may change between frames, and are checked then", async () => {
    const encoder = await start();
    for (const [name, value] of [["speed", 11], ["quantizationParameter", 9], ["kbps", -1], ["frameRate", 0]]) {
      const good = encoder[name];
      encoder[name] = value;
      assert.throws(() => encoder.addFrameRgba(pattern(64, 48, 0)), RangeError, name);
      encoder[name] = good;
    }
    encoder.addFrameRgba(pattern(64, 48, 0));
    encoder.speed = 10;
    encoder.quantizationParameter = 45;
    encoder.addFrameRgba(pattern(64, 48, 1));
    encoder.kbps = 500;
    encoder.addFrameRgba(pattern(64, 48, 2));
    encoder.frameRate = NaN;
    assert.throws(() => encoder.finalize(), { message: "frameRate must be greater than 0, not NaN" });
    encoder.frameRate = 25;
    assert.equal(videoTrack(encoder.finalize()).samples.length, 3);
    encoder.delete();
  });

  test("the size and structure are locked between initialize and finalize", async () => {
    const encoder = await start();
    for (const name of LOCKED) {
      const before = encoder[name];
      assert.throws(() => { encoder[name] = 2; }, { message: `Cannot set ${name} after initialize` });
      assert.strictEqual(encoder[name], before);
    }
    for (const name of Object.keys(DEFAULTS).filter(name => !LOCKED.includes(name))) encoder[name] = DEFAULTS[name];
    encoder.addFrameRgba(pattern(64, 48, 0));
    encoder.finalize();
    for (const name of LOCKED) encoder[name] = DEFAULTS[name];
    encoder.delete();
  });

  test("use before initialize, after finalize, and after delete", async () => {
    const encoder = await create();
    const uses = {
      addFrameRgba: () => encoder.addFrameRgba(pattern(64, 48, 0)),
      addFrameYuv: () => encoder.addFrameYuv(new Uint8Array(64 * 48 * 1.5)),
      addFrame: () => encoder.addFrame(pattern(64, 48, 0), "bgra"),
      addFrameCanvas: () => encoder.addFrameCanvas({ width: 64, height: 48 }),
      addAudioTrack: () => encoder.addAudioTrack({ codec: "aac", sampleRate: 48000, numberOfChannels: 2 }),
      addAudioChunk: () => encoder.addAudioChunk(new Uint8Array(10)),
      finalize: () => encoder.finalize(),
    };
    const eachThrows = message => {
      for (const [name, use] of Object.entries(uses)) assert.throws(use, { message }, name);
    };
    eachThrows("Function initialize has not been called");
    encoder.initialize();
    assert.throws(() => encoder.initialize(), { message: "Cannot call initialize more than once without calling finalize" });
    assert.throws(() => encoder.finalize(), { message: "No frames were added" });
    encoder.addFrameRgba(pattern(64, 48, 0));
    encoder.finalize();
    eachThrows("Function initialize has not been called");
    encoder.delete();
    eachThrows("The encoder was deleted");
    assert.throws(() => encoder.initialize(), { message: "The encoder was deleted" });
    encoder.delete(); // Harmless.
  });

  test("wrong frames", async () => {
    const encoder = await start();
    const message = (format, expected, actual) => ({ name: "RangeError", message: `A 64x48 ${format} frame has ${expected} bytes, not ${actual}` });
    assert.throws(() => encoder.addFrameRgba(new Uint8Array(64 * 48 * 3)), message("rgba", 12288, 9216));
    assert.throws(() => encoder.addFrameRgba(new Uint8Array(0)), message("rgba", 12288, 0));
    assert.throws(() => encoder.addFrameYuv(new Uint8Array(12288)), message("i420", 4608, 12288));
    assert.throws(() => encoder.addFrame(new Uint8Array(1), "nv12"), message("nv12", 4608, 1));
    assert.throws(() => encoder.addFrame(new Uint8Array(12288), "rgb"), { name: "RangeError", message: "Unknown pixel format: rgb" });
    for (const duration of [0, -1, NaN, Infinity]) {
      assert.throws(() => encoder.addFrameRgba(pattern(64, 48, 0), { duration }), { name: "RangeError", message: `duration must be greater than 0, not ${duration}` });
    }
    // None of them left anything behind.
    encoder.addFrameRgba(pattern(64, 48, 0));
    assert.equal(videoTrack(encoder.finalize()).samples.length, 1);
    encoder.delete();
  });

  test("every documented buffer type", async () => {
    const rgba = pattern(64, 48, 3);
    const padded = new Uint8Array(rgba.length + 7);
    padded.set(rgba, 7);
    const shared = new Uint8Array(new SharedArrayBuffer(rgba.length));
    shared.set(rgba);
    const encode = async buffer => {
      const encoder = await start();
      encoder.addFrameRgba(buffer);
      const file = encoder.finalize();
      encoder.delete();
      return file;
    };
    const expected = await encode(rgba);
    for (const [name, buffer] of Object.entries({
      ArrayBuffer: rgba.buffer, Uint8ClampedArray: new Uint8ClampedArray(rgba), Int8Array: new Int8Array(rgba.buffer), Uint32Array: new Uint32Array(rgba.buffer),
      DataView: new DataView(rgba.buffer), "offset view": padded.subarray(7), Buffer: Buffer.from(rgba), SharedArrayBuffer: shared.buffer, "shared view": shared,
    })) assert.deepEqual(await encode(buffer), expected, name);
    const text = "~".repeat(64 * 48 * 4);
    assert.deepEqual(await encode(text), await encode(new TextEncoder().encode(text)), "string");
  });

  test("reuse after finalize, also with another size", async () => {
    const once = async (encoder, width, height) => {
      Object.assign(encoder, { width, height });
      encoder.initialize();
      for (let i = 0; i < 5; ++i) encoder.addFrameRgba(pattern(width, height, i));
      return encoder.finalize();
    };
    const reused = await HME.createH264MP4Encoder();
    for (const [width, height] of [[64, 48], [64, 48], [130, 66], [16, 16], [320, 180]]) {
      const fresh = await HME.createH264MP4Encoder();
      assert.deepEqual(await once(reused, width, height), await once(fresh, width, height), `${width}x${height}`);
      fresh.delete();
    }
    reused.delete();
  });

  test("debug logs every frame", async t => {
    const log = t.mock.method(console, "log", () => {});
    const encoder = await start({ debug: true });
    for (let i = 0; i < 3; ++i) encoder.addFrameRgba(pattern(64, 48, i));
    encoder.finalize();
    encoder.delete();
    assert.equal(log.mock.callCount(), 3);
    assert.match(log.mock.calls[0].arguments[0], /^frame=0, key=true, bytes=\d+$/);
    assert.match(log.mock.calls[2].arguments[0], /^frame=2, key=false, bytes=\d+$/);
  });

  test("two encoders do not disturb each other", async () => {
    const alone = async index => {
      const encoder = await start();
      for (let i = 0; i < 6; ++i) encoder.addFrameRgba(pattern(64, 48, i * index));
      const file = encoder.finalize();
      encoder.delete();
      return file;
    };
    const [a, b] = [await start({ outputFilename: "a.mp4" }), await start({ outputFilename: "b.mp4" })];
    for (let i = 0; i < 6; ++i) {
      a.addFrameRgba(pattern(64, 48, i));
      b.addFrameRgba(pattern(64, 48, i * 9));
    }
    assert.deepEqual(a.finalize(), await alone(1));
    a.delete();
    assert.deepEqual(b.finalize(), await alone(9));
    b.delete();
  });

  test("works behind a Proxy (issue #19)", async () => {
    const direct = await start();
    direct.addFrameRgba(pattern(64, 48, 0));
    const proxy = new Proxy(await HME.createH264MP4Encoder(), {});
    proxy.width = 64;
    proxy.height = 48;
    proxy.initialize();
    proxy.addFrameRgba(pattern(64, 48, 0));
    const file = proxy.finalize();
    assert.deepEqual(file, direct.finalize());
    assert.deepEqual(proxy.FS.readFile(proxy.outputFilename), file);
    proxy.delete();
    direct.delete();
  });
});

describe("FS", () => {
  test("holds the file that finalize returns, under outputFilename", async () => {
    const encoder = await start({ outputFilename: "movie.mp4" });
    encoder.addFrameRgba(solid(64, 48, [10, 200, 30]));
    const file = encoder.finalize();
    encoder.delete();
    // Files outlive the encoder, and all encoders share them.
    const { FS } = await HME.createH264MP4Encoder();
    assert.deepEqual(FS.readFile("movie.mp4"), file);
    assert.deepEqual(FS.readFile("/movie.mp4"), file);
    assert.deepEqual(FS.readFile("./movie.mp4", { encoding: "binary" }), file);
    assert.deepEqual(FS.stat("movie.mp4"), { size: file.length });
    assert.ok(FS.readdir("/").includes("movie.mp4"));
    FS.rename("movie.mp4", "renamed.mp4");
    assert.throws(() => FS.readFile("movie.mp4"), { message: "No such file: movie.mp4" });
    assert.equal(FS.stat("renamed.mp4").size, file.length);
    FS.unlink("renamed.mp4");
    assert.ok(!FS.readdir("/").includes("renamed.mp4"));
    for (const use of [() => FS.unlink("renamed.mp4"), () => FS.stat("renamed.mp4"), () => FS.rename("renamed.mp4", "x")]) assert.throws(use, /No such file: renamed\.mp4/);
  });

  test("copies what goes in and out, so a file can be transferred or changed", async () => {
    const encoder = await start();
    encoder.addFrameRgba(pattern(64, 48, 0));
    const file = encoder.finalize();
    encoder.delete();
    const original = file.slice();
    structuredClone(file, { transfer: [file.buffer] });
    const { FS } = encoder;
    assert.deepEqual(FS.readFile("output.mp4"), original);
    FS.readFile("output.mp4").fill(0);
    assert.deepEqual(FS.readFile("output.mp4"), original);
    const data = new Uint8Array([1, 2, 3]);
    FS.writeFile("bytes", data);
    data.fill(0);
    assert.deepEqual(FS.readFile("bytes"), new Uint8Array([1, 2, 3]));
    FS.unlink("bytes");
  });

  test("folders", async () => {
    const encoder = await HME.createH264MP4Encoder();
    const { FS } = encoder;
    FS.mkdir("/videos");
    Object.assign(encoder, { width: 64, height: 48, outputFilename: "/videos/first.mp4" });
    encoder.initialize();
    encoder.addFrameRgba(pattern(64, 48, 0));
    const file = encoder.finalize();
    encoder.delete();
    assert.deepEqual(FS.readFile("/videos/first.mp4"), file);
    for (const path of ["/videos", "videos/", "./videos"]) assert.deepEqual(FS.readdir(path), [".", "..", "first.mp4"]);
    for (const root of ["/", ".", "./", ""]) assert.ok(FS.readdir(root).includes("videos"), root);
    FS.unlink("/videos/first.mp4");
  });

  test("writeFile and text", async () => {
    const { FS } = await HME.createH264MP4Encoder();
    FS.writeFile("note.txt", "héllo");
    assert.equal(FS.readFile("note.txt", { encoding: "utf8" }), "héllo");
    assert.deepEqual(FS.readFile("note.txt"), new TextEncoder().encode("héllo"));
    FS.writeFile("note.txt", new Uint8Array([1, 2]).subarray(1));
    assert.deepEqual(FS.readFile("note.txt"), new Uint8Array([2]));
    FS.unlink("note.txt");
  });

  test("keeps its own copy, so transferring or changing an array does not harm the file", async () => {
    const encoder = await start({ outputFilename: "kept.mp4" });
    encoder.addFrameRgba(solid(64, 48, [10, 200, 30]));
    const file = encoder.finalize();
    const expected = file.slice();
    structuredClone(file, { transfer: [file.buffer] });
    assert.equal(file.length, 0);
    encoder.FS.readFile("kept.mp4").fill(0);
    assert.deepEqual(encoder.FS.readFile("kept.mp4"), expected);
    encoder.FS.unlink("kept.mp4");
    encoder.delete();
  });
});

describe("worker encoder", () => {
  const open = settings => HME.createH264MP4WorkerEncoder({ width: 64, height: 48, workers: 1, ...settings });

  const FRACTIONS = [
    [{ width: 64.5 }, "width must be an integer from 2 to 8176, not 64.5"],
    [{ speed: 1.5 }, "speed must be an integer from 0 to 10, not 1.5"],
  ];
  for (const [settings, message] of [...INVALID, ...FRACTIONS]) {
    test(`create with ${JSON.stringify(settings)}`, () => assert.rejects(open(settings), { name: "RangeError", message }));
  }
  for (const workers of [0, -1, 1.5, NaN]) {
    test(`${workers} workers`, () => assert.rejects(open({ workers }), { name: "RangeError", message: `workers must be a positive integer, not ${workers}` }));
  }

  test("defaults, and the number of workers", async () => {
    const encoder = await HME.createH264MP4WorkerEncoder({ width: 64, height: 48 });
    assert.deepEqual([encoder.frameRate, encoder.kbps, encoder.speed, encoder.quantizationParameter], [30, 0, 0, 33]);
    assert.ok(encoder.workers >= 1 && encoder.workers <= 8);
    encoder.delete();
    const single = await open({ workers: 4, groupOfPictures: 0 });
    assert.equal(single.workers, 1, "There is only one group to encode");
    single.delete();
  });

  test("workers that a short queue cannot keep busy are not started", async () => {
    for (const [settings, wanted] of [[{ maxQueuedFrames: 20 }, 2], [{ maxQueuedFrames: 40 }, 3], [{}, 8], [{ maxQueuedFrames: 1000 }, 8]]) {
      const encoder = await open({ workers: 8, groupOfPictures: 20, ...settings });
      encoder.delete();
      assert.equal(encoder.workers, wanted, JSON.stringify(settings));
    }
  });

  test("the default distance between key frames depends on the size, not on the machine", async () => {
    for (const [width, height, wanted] of [[64, 48, 20], [1920, 1080, 20], [2560, 1440, 12], [3840, 2160, 5]]) {
      const data = new Uint8Array((width * height * 3) / 2).fill(128);
      for (const workers of [1, 3]) {
        const encoder = await open({ width, height, workers, speed: 10 });
        for (let i = 0; i <= wanted; ++i) await encoder.addFrame({ data, format: "i420" });
        const keys = videoTrack(await encoder.finalize()).samples.flatMap(({ isKey }, i) => (isKey ? [i] : []));
        encoder.delete();
        assert.deepEqual(keys, [0, wanted], `${width}x${height} with ${workers} workers`);
      }
    }
  });

  test("transferred frames are not kept", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc");
    const size = 640 * 480 * 4;
    const encoder = await open({ width: 640, height: 480, speed: 10 });
    const memory = () => {
      collect();
      return process.memoryUsage().arrayBuffers / size;
    };
    const before = memory();
    for (let i = 0; i < 100; ++i) await encoder.addFrame({ data: new Uint8Array(size), format: "rgba", transfer: true });
    await encoder.finalize();
    const kept = memory() - before;
    encoder.delete();
    assert.ok(kept < 10, `${kept.toFixed(0)} of 100 frames are still in memory`);
  });

  test("a finished or deleted encoder does not keep the video", async () => {
    setFlagsFromString("--expose-gc");
    const collect = runInNewContext("gc");
    const size = 32 << 20;
    const memory = async () => {
      // Node frees the memory of an array some time after collecting it.
      for (let i = 0; i < 3; ++i) {
        await new Promise(resolve => setTimeout(resolve, 20));
        collect();
      }
      return process.memoryUsage().arrayBuffers;
    };
    for (const end of ["finalize", "delete"]) {
      const encoder = await open();
      await encoder.addFrame({ data: pattern(64, 48, 0), format: "rgba" });
      encoder.addAudioTrack({ codec: "aac", sampleRate: 48000, numberOfChannels: 2 });
      const before = await memory();
      encoder.addAudioChunk(new Uint8Array(size)); // Kept in the same way as video.
      assert.ok(await memory() - before > size / 2);
      await encoder[end]();
      const kept = await memory() - before;
      assert.ok(kept < size / 2, `${(kept / 1e6).toFixed(0)} MB are still in memory after ${end}`);
      encoder.delete();
    }
  });

  test("delete right after finalize does not harm a file that is complete", async () => {
    const encoder = await open({ groupOfPictures: 1 });
    await encoder.addFrame({ data: pattern(64, 48, 0), format: "rgba" });
    encoder.addAudioTrack({ codec: "aac", sampleRate: 48000, numberOfChannels: 2 });
    await new Promise(resolve => setTimeout(resolve, 500)); // Now the worker is done.
    const file = encoder.finalize();
    encoder.delete();
    assert.equal(videoTrack(await file).samples.length, 1);
    const empty = await open();
    const nothing = empty.finalize();
    empty.delete();
    await assert.rejects(nothing, { message: "No frames were added" });
  });

  test("wrong frames reject, and leave the encoder usable", async () => {
    const encoder = await open();
    const frame = { data: pattern(64, 48, 0), format: "rgba" };
    await assert.rejects(encoder.addFrame({ data: new Uint8Array(5), format: "rgba" }), { name: "RangeError", message: "A 64x48 rgba frame has 12288 bytes, not 5" });
    await assert.rejects(encoder.addFrame({ data: frame.data, format: "rgb" }), { name: "TypeError", message: "Unsupported frame source or pixel format" });
    await assert.rejects(encoder.addFrame(frame.data), { name: "TypeError", message: "Unsupported frame source or pixel format" });
    await assert.rejects(encoder.addFrame(frame, { duration: 0 }), { name: "RangeError", message: "duration must be greater than 0, not 0" });
    for (const [name, value] of [["speed", 11], ["quantizationParameter", 9], ["kbps", 1.5], ["frameRate", -1]]) {
      const good = encoder[name];
      encoder[name] = value;
      await assert.rejects(encoder.addFrame(frame), RangeError, name);
      encoder[name] = good;
    }
    await encoder.addFrame(frame);
    assert.equal(videoTrack(await encoder.finalize()).samples.length, 1);
    await assert.rejects(encoder.addFrame(frame), { message: "The video is already finished" });
    await assert.rejects(encoder.finalize(), { message: "The video is already finished" });
    encoder.delete();
    await assert.rejects(encoder.addFrame(frame), { message: "The encoder was deleted" });
    await assert.rejects(encoder.finalize(), { message: "The encoder was deleted" });
    assert.throws(() => encoder.addAudioChunk(new Uint8Array(1)), { message: "The encoder was deleted" });
    encoder.delete(); // Harmless.
  });

  test("a video without frames", async () => {
    const encoder = await open();
    await assert.rejects(encoder.finalize(), { message: "No frames were added" });
    encoder.delete();
  });

  test("the worker script from a file", async () => {
    const encode = async worker => {
      const encoder = await open({ worker });
      await encoder.addFrame({ data: pattern(64, 48, 0), format: "rgba" });
      const file = await encoder.finalize();
      encoder.delete();
      return file;
    };
    const expected = await encode();
    assert.deepEqual(await encode(new URL(resolveUrl("h264-mp4-encoder/worker"))), expected, "URL");
    assert.deepEqual(await encode(require.resolve("h264-mp4-encoder/worker")), expected, "path");
    await assert.rejects(open({ worker: new URL("./missing.js", import.meta.url) }), /missing\.js/);
  });

  test("transfer gives the memory away, and the default does not", async () => {
    const encoder = await open();
    const [kept, given] = [pattern(64, 48, 0), pattern(64, 48, 1)];
    await encoder.addFrame({ data: kept, format: "rgba" });
    await encoder.addFrame({ data: given, format: "rgba", transfer: true });
    assert.equal(kept.length, 12288);
    assert.equal(given.length, 0);
    assert.equal(videoTrack(await encoder.finalize()).samples.length, 2);
    encoder.delete();
  });
});
