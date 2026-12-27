// The wasm option, in all its forms, for both encoders.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { patterns } from "../support/frames.mjs";
import { HME, require, resolveUrl } from "../support/package.mjs";

const [width, height] = [128, 96];
const frames = patterns(width, height, 25);
const ENCODERS = {
  async sync(options, settings) {
    const encoder = Object.assign(await HME.createH264MP4Encoder(options), { width, height }, settings);
    encoder.initialize();
    for (const frame of frames) encoder.addFrameRgba(frame);
    const file = encoder.finalize();
    encoder.delete();
    return file;
  },
  async worker(options, settings) {
    const encoder = await HME.createH264MP4WorkerEncoder({ width, height, workers: 2, groupOfPictures: 10, ...options, ...settings });
    for (const data of frames) await encoder.addFrame({ data, format: "rgba" });
    const file = await encoder.finalize();
    encoder.delete();
    return file;
  },
};
const bytes = Object.fromEntries(["simd", "scalar"].map(name => [name, readFileSync(require.resolve(`h264-mp4-encoder/${name}.wasm`))]));

let server, origin;
before(async () => {
  server = createServer(({ url }, response) => {
    const file = bytes[url.slice(1).replace(".wasm", "")];
    // Deliberately the wrong type, which many servers send.
    response.writeHead(file ? 200 : 404, { "Content-Type": "text/plain" }).end(file ?? "not here");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

for (const [name, encode] of Object.entries(ENCODERS)) {
  describe(name, () => {
    for (const build of ["simd", "scalar"]) {
      test(`${build}.wasm from every kind of source gives the same bytes`, async () => {
        const expected = await encode({});
        const file = resolveUrl(`h264-mp4-encoder/${build}.wasm`);
        const sources = {
          Buffer: bytes[build],
          ArrayBuffer: new Uint8Array(bytes[build]).buffer,
          Module: await WebAssembly.compile(bytes[build]),
          "file: URL": new URL(file),
          "file: string": file,
          "http: URL": new URL(`${origin}/${build}.wasm`),
          "http: string": `${origin}/${build}.wasm`,
          Response: await fetch(`${origin}/${build}.wasm`),
        };
        for (const [kind, wasm] of Object.entries(sources)) assert.equal(Buffer.compare(await encode({ wasm }), expected), 0, kind);
      });
    }

    test("scalar.wasm matches simd.wasm at every speed and in every mode", async () => {
      const [simd, scalar] = [{ wasm: await WebAssembly.compile(bytes.simd) }, { wasm: await WebAssembly.compile(bytes.scalar) }];
      const modes = [...Array.from({ length: 11 }, (_, speed) => ({ speed })), { kbps: 300 }, { temporalDenoise: true }, { quantizationParameter: 10 }, { quantizationParameter: 51 }];
      for (const mode of modes) assert.equal(Buffer.compare(await encode(scalar, mode), await encode(simd, mode)), 0, JSON.stringify(mode));
    });

    test("failures to load reject with the reason", async () => {
      await assert.rejects(encode({ wasm: `${origin}/missing.wasm` }), { message: `Cannot load the WebAssembly from ${origin}/missing.wasm: HTTP 404` });
      await assert.rejects(encode({ wasm: new Uint8Array(8) }), /^Error: Cannot compile the WebAssembly: .*scalar\.wasm\.$/s);
      await assert.rejects(encode({ wasm: new URL("./missing.wasm", import.meta.url) }), { code: "ENOENT" });
      assert.ok((await encode({})).length, "A failure must not spoil later attempts");
    });
  });
}

test("the avcC record of the High profile, which browsers' encoders use, has its additional fields", async () => {
  const { exports: native } = await WebAssembly.instantiate(await WebAssembly.compile(bytes.simd), {});
  native._initialize();
  const store = data => {
    const pointer = native.hme_alloc(data.length);
    new Uint8Array(native.memory.buffer, pointer, data.length).set(data);
    return pointer;
  };
  for (const [profile, more] of [[66, []], [77, []], [100, [0xfd, 0xf8, 0xf8, 0]]]) {
    const [sps, pps] = [[0x67, profile, 0, 31, 1, 2, 3], [0x68, 4, 5]];
    const muxer = native.hme_muxer_create();
    assert.equal(native.hme_muxer_video(muxer, width, height, 1, store(sps), sps.length, store(pps), pps.length), 0);
    const size = native.hme_muxer_init_segment(muxer);
    const header = Buffer.from(native.memory.buffer, native.hme_muxer_output(muxer), size);
    const at = header.indexOf("avcC") - 4;
    const record = [1, profile, 0, 31, 0xff, 0xe1, 0, sps.length, ...sps, 1, 0, pps.length, ...pps, ...more];
    assert.deepEqual([...header.subarray(at + 8, at + header.readUInt32BE(at))], record, `profile ${profile}`);
    native.hme_muxer_destroy(muxer);
  }
});
