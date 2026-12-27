// The backend option where there is neither a WebCodecs encoder nor WebGPU. The browser tests cover the rest.
import assert from "node:assert/strict";
import { test } from "node:test";
import { patterns } from "../support/frames.mjs";
import { HME, load, require } from "../support/package.mjs";

const [width, height] = [128, 96];
const frames = patterns(width, height, 12);
const encode = async options => {
  const encoder = await HME.createH264MP4WorkerEncoder({ width, height, workers: 2, groupOfPictures: 5, ...options });
  const { backend } = encoder;
  for (const data of frames) await encoder.addFrame({ data, format: "rgba" });
  const file = await encoder.finalize();
  encoder.delete();
  return { backend, file };
};

test('"webcodecs" is refused in Node, with advice', async () => {
  await assert.rejects(encode({ backend: "webcodecs" }), {
    name: "Error",
    message: 'There is no WebCodecs VideoEncoder here. It needs a recent browser and a page from https or localhost. Use the backend "auto" or "wasm" instead.',
  });
});

test('"webgpu" is refused in Node, with advice, also if its file is loaded', async () => {
  const message = 'There is no WebGPU here. It needs a recent browser and a page from https or localhost. Use the backend "wasm" instead.';
  await assert.rejects(encode({ backend: "webgpu" }), { name: "Error", message });
  await load("h264-mp4-encoder/webgpu");
  require("h264-mp4-encoder/webgpu");
  await assert.rejects(encode({ backend: "webgpu" }), { name: "Error", message });
});

test('"auto" uses our encoder in Node, and changes nothing', async () => {
  const wanted = await encode({});
  assert.equal(wanted.backend, "wasm");
  for (const backend of ["wasm", "auto"]) assert.deepEqual(await encode({ backend }), wanted);
});

test("an unknown backend is refused", async () => {
  for (const backend of ["gpu", "", 1]) {
    await assert.rejects(encode({ backend }), { name: "RangeError", message: `backend must be "wasm", "webcodecs", "webgpu" or "auto", not ${backend}` });
  }
});

test("the backend cannot be set", async () => {
  const encoder = await HME.createH264MP4WorkerEncoder({ width, height, workers: 1 });
  assert.throws(() => { encoder.backend = "webcodecs"; }, TypeError);
  assert.equal(encoder.backend, "wasm");
  encoder.delete();
});
