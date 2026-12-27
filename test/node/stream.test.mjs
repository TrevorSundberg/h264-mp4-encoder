// onData: the file in pieces.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode, hasFfmpeg, probe, save } from "../support/ffmpeg.mjs";
import { patterns } from "../support/frames.mjs";
import { boxes, videoTrack } from "../support/mp4.mjs";
import { HME } from "../support/package.mjs";

const [width, height] = [176, 144];
const frames = patterns(width, height, 50);
const join = pieces => new Uint8Array(Buffer.concat(pieces));

async function sync(settings) {
  const encoder = Object.assign(await HME.createH264MP4Encoder(), { width, height }, settings);
  encoder.initialize();
  for (const frame of frames) encoder.addFrameRgba(frame);
  const file = encoder.finalize();
  encoder.delete();
  return file;
}
async function worker(settings) {
  const encoder = await HME.createH264MP4WorkerEncoder({ width, height, workers: 3, ...settings });
  for (const data of frames) await encoder.addFrame({ data, format: "rgba" });
  const file = await encoder.finalize();
  encoder.delete();
  return file;
}

describe("onData", () => {
  for (const [name, encode] of Object.entries({ sync, worker })) {
    test(`${name}: the pieces form a valid file with the same frames`, async () => {
      const pieces = [];
      const result = await encode({ onData: piece => pieces.push(piece) });
      assert.deepEqual(result, new Uint8Array(0));
      // The header, then one fragment per group: 20, 20 and 10 frames.
      assert.deepEqual(pieces.map(piece => boxes(piece).map(({ type }) => type)), [["ftyp", "moov"], ["moof", "mdat"], ["moof", "mdat"], ["moof", "mdat"]]);

      const [streamed, plain] = [videoTrack(join(pieces)), videoTrack(await encode({}))];
      assert.equal(streamed.samples.length, 50);
      streamed.samples.forEach((sample, i) => {
        const { data, isKey, start, duration } = plain.samples[i];
        assert.deepEqual({ ...sample, offset: 0 }, { data, isKey, start, duration, offset: 0 }, `frame ${i}`);
      });
      if (hasFfmpeg) {
        const path = save(join(pieces));
        assert.equal(decode(path, width, height).length, 50);
        assert.ok(Math.abs(probe(path).packets.at(-1).pts_time - 49 / 30) < 1e-4);
      }
    });
  }

  test("sync and worker pieces are identical", async () => {
    const [a, b] = [[], []];
    await sync({ onData: piece => a.push(piece) });
    await worker({ onData: piece => b.push(piece) });
    assert.deepEqual(a, b);
  });

  test("pieces arrive while encoding, not all at the end", async () => {
    let count = 0;
    const encoder = Object.assign(await HME.createH264MP4Encoder(), { width, height, groupOfPictures: 5, onData: () => ++count });
    encoder.initialize();
    const seen = frames.slice(0, 20).map(frame => {
      encoder.addFrameRgba(frame);
      return count;
    });
    encoder.finalize();
    encoder.delete();
    assert.equal(seen[4], 0);
    assert.equal(seen[5], 2, "the header and the first group");
    assert.equal(seen[19], 4);
    assert.equal(count, 5);
  });

  test("a throwing onData reaches the caller of the synchronous encoder", async () => {
    const encoder = Object.assign(await HME.createH264MP4Encoder(), { width, height, groupOfPictures: 2, onData: () => { throw new Error("disk full"); } });
    encoder.initialize();
    encoder.addFrameRgba(frames[0]);
    encoder.addFrameRgba(frames[1]);
    assert.throws(() => encoder.addFrameRgba(frames[2]), { message: "disk full" });
    encoder.delete();
  });
});
