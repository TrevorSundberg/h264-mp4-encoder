// Every way to load the package in Node, each running the README examples.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { decode, hasFfmpeg, save } from "../support/ffmpeg.mjs";
import { patterns } from "../support/frames.mjs";
import { videoTrack } from "../support/mp4.mjs";
import { load, packageRoot, require } from "../support/package.mjs";

const ENTRIES = {
  "import": () => load("h264-mp4-encoder"),
  "require": async () => require("h264-mp4-encoder"),
  "import, default": async () => (await load("h264-mp4-encoder")).default,
  "import slim": () => load("h264-mp4-encoder/slim"),
  "import slim, default": async () => (await load("h264-mp4-encoder/slim")).default,
  "version 1 path, require": async () => require("h264-mp4-encoder/embuild/dist/h264-mp4-encoder.node.js"),
  "version 1 path without an extension": async () => require("h264-mp4-encoder/embuild/dist/h264-mp4-encoder.node"),
  "version 1 path of the types": async () => require("h264-mp4-encoder/embuild/dist/h264-mp4-encoder"),
  "version 1 path, import": async () => (await load("h264-mp4-encoder/embuild/dist/h264-mp4-encoder.node.js")).default,
  "script file as CommonJS": async () => new Function(`${readFileSync(join(packageRoot, "dist", "h264-mp4-encoder.min.js"), "utf8")}; return HME;`)(),
};

for (const [name, open] of Object.entries(ENTRIES)) {
  describe(name, () => {
    test("the version 1 README example, unchanged", async t => {
      const HME = await open();
      const log = t.mock.method(console, "log", () => {});
      await HME.createH264MP4Encoder().then(encoder => {
        // Must be a multiple of 2.
        encoder.width = 100;
        encoder.height = 100;
        encoder.initialize();
        // Add a single gray frame, the alpha is ignored.
        encoder.addFrameRgba(new Uint8Array(encoder.width * encoder.height * 4).fill(128))
        // For canvas:
        // encoder.addFrameRgba(ctx.getImageData(0, 0, encoder.width * encoder.height).data);
        encoder.finalize();
        const uint8Array = encoder.FS.readFile(encoder.outputFilename);
        console.log(uint8Array);
        encoder.delete();
      })
      assert.equal(log.mock.callCount(), 1);
      const file = log.mock.calls[0].arguments[0];
      assert.ok(file instanceof Uint8Array);
      const { codec, samples } = videoTrack(file);
      assert.equal(codec, "avc1");
      assert.equal(samples.length, 1);
      if (hasFfmpeg) {
        const [frame] = decode(save(file), 100, 100);
        // Gray 128 is luma 126 in limited range.
        for (const value of frame.subarray(0, 100 * 100)) assert.ok(Math.abs(value - 126) <= 1, `luma ${value}`);
      }
    });

    test("the worker encoder", async () => {
      const HME = await open();
      const frames = patterns(64, 48, 25);
      const encoder = await HME.createH264MP4WorkerEncoder({ width: 64, height: 48, workers: 2, groupOfPictures: 10 });
      assert.equal(encoder.workers, 2);
      for (const data of frames) await encoder.addFrame({ data, format: "rgba" });
      const file = await encoder.finalize();
      encoder.delete();
      assert.equal(videoTrack(file).samples.length, 25);
      if (hasFfmpeg) assert.equal(decode(save(file), 64, 48).length, 25);
    });
  });
}

test("the package exports exactly the two documented functions", async () => {
  for (const open of [ENTRIES.import, ENTRIES.require, ENTRIES["import slim"]]) {
    const names = Object.keys(await open()).filter(name => name !== "default" && name !== "module.exports");
    assert.deepEqual(names.sort(), ["createH264MP4Encoder", "createH264MP4WorkerEncoder"]);
  }
});

test("a hosted worker script, by path and by URL", async () => {
  const HME = await ENTRIES.import();
  const path = require.resolve("h264-mp4-encoder/worker");
  const data = patterns(64, 48, 1)[0];
  for (const worker of [path, pathToFileURL(path)]) {
    const encoder = await HME.createH264MP4WorkerEncoder({ width: 64, height: 48, workers: 1, worker });
    await encoder.addFrame({ data, format: "rgba" });
    assert.equal(videoTrack(await encoder.finalize()).samples.length, 1);
    encoder.delete();
  }
});

test("the separate files can be found by name", () => {
  for (const name of ["worker", "simd.wasm", "scalar.wasm", "package.json", "embuild/dist/h264-mp4-encoder.web", "embuild/dist/h264-mp4-encoder.web.js"]) assert.ok(require.resolve(`h264-mp4-encoder/${name}`));
});
