// Samples, slices and key frames.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decode, hasFfmpeg, needsFfmpeg, probe, save } from "../support/ffmpeg.mjs";
import { noise, patterns } from "../support/frames.mjs";
import { boxes, nalUnits, videoTrack } from "../support/mp4.mjs";
import { HME } from "../support/package.mjs";

const [width, height] = [176, 144];
async function encode(settings, frames) {
  const pieces = [];
  const { fragmented, ...rest } = settings;
  const encoder = Object.assign(await HME.createH264MP4Encoder(), { width, height, onData: fragmented ? piece => pieces.push(piece) : null }, rest);
  encoder.initialize();
  for (const frame of frames) encoder.addFrameRgba(frame);
  const file = encoder.finalize();
  encoder.delete();
  return fragmented ? new Uint8Array(Buffer.concat(pieces)) : file;
}

test("the index precedes the media, so that a download plays at once", async () => {
  assert.deepEqual(boxes(await encode({}, patterns(width, height, 3))).map(({ type }) => type), ["ftyp", "moov", "mdat"]);
});

for (const fragmented of [false, true]) {
  const kind = fragmented ? "fragmented" : "plain";
  for (const [groupOfPictures, isKey] of [[1, () => true], [7, i => i % 7 === 0], [20, i => i % 20 === 0], [0, i => i === 0]]) {
    test(`${kind}, groups of ${groupOfPictures}: only true key frames are marked as such`, async () => {
      const file = await encode({ groupOfPictures, fragmented }, patterns(width, height, 45));
      const { samples } = videoTrack(file);
      assert.equal(samples.length, 45);
      samples.forEach((sample, i) => {
        assert.equal(sample.isKey, isKey(i), `frame ${i}`);
        assert.deepEqual(nalUnits(sample.data).map(({ type }) => type), [isKey(i) ? 5 : 1], `frame ${i}`);
      });
      if (hasFfmpeg) {
        const path = save(file);
        assert.deepEqual(probe(path).packets.map(({ flags }) => flags.startsWith("K")), samples.map((_, i) => isKey(i)));
        assert.equal(decode(path, width, height).length, 45);
      }
    });
  }

  test(`${kind}: desiredNaluBytes splits frames into slices, still one sample per frame`, async () => {
    const frames = Array.from({ length: 12 }, (_, i) => noise(width * height * 4, i + 1));
    const file = await encode({ desiredNaluBytes: 1000, groupOfPictures: 5, quantizationParameter: 28, fragmented }, frames);
    const { samples } = videoTrack(file);
    assert.equal(samples.length, 12);
    samples.forEach((sample, i) => {
      const units = nalUnits(sample.data);
      assert.ok(units.length > 5, `frame ${i} has ${units.length} slices`);
      for (const { type, size } of units) {
        assert.equal(type, i % 5 ? 1 : 5);
        assert.ok(size < 2000, `a slice of ${size} bytes`);
      }
    });
    if (hasFfmpeg) {
      const path = save(file);
      assert.equal(probe(path).packets.length, 12);
      assert.equal(decode(path, width, height).length, 12);
    }
  });
}

test("the smallest desiredNaluBytes still give a valid video", needsFfmpeg, async () => {
  // One slice per macroblock at most, and ffmpeg warns about more than 32 slices.
  const small = { width: 64, height: 64 };
  const frames = Array.from({ length: 3 }, (_, i) => noise(64 * 64 * 4, i + 1));
  const broken = [];
  for (const desiredNaluBytes of [1, 2, 3, 4, 20, 100]) {
    const path = save(await encode({ ...small, desiredNaluBytes }, frames));
    try {
      assert.equal(decode(path, 64, 64).length, 3);
    } catch {
      broken.push(desiredNaluBytes);
    }
  }
  assert.deepEqual(broken, [], "These values give a video with errors");
});
