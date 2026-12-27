// When each frame is shown, in both encoders.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { hasFfmpeg, probe, save } from "../support/ffmpeg.mjs";
import { patterns } from "../support/frames.mjs";
import { videoTrack } from "../support/mp4.mjs";
import { HME } from "../support/package.mjs";

const [width, height] = [64, 48];
const ENCODERS = {
  async sync(settings, frames, before = () => {}) {
    const encoder = Object.assign(await HME.createH264MP4Encoder(), { width, height }, settings);
    encoder.initialize();
    frames.forEach(({ data, duration }) => encoder.addFrameRgba(data, duration && { duration }));
    before(encoder);
    const file = encoder.finalize();
    encoder.delete();
    return file;
  },
  async worker(settings, frames, before = () => {}) {
    const encoder = await HME.createH264MP4WorkerEncoder({ width, height, workers: 2, ...settings });
    for (const { data, duration } of frames) await encoder.addFrame({ data, format: "rgba" }, duration && { duration });
    before(encoder);
    const file = await encoder.finalize();
    encoder.delete();
    return file;
  },
};
const make = (count, durationOf = () => undefined) => patterns(width, height, count).map((data, i) => ({ data, duration: durationOf(i) }));

/** Frame i must start at `startOf(i)` seconds, to within a tick, however long the video is. */
function checkStarts(file, count, startOf) {
  const { samples, timescale, duration } = videoTrack(file);
  assert.equal(samples.length, count);
  samples.forEach(({ start }, i) => assert.ok(Math.abs(start - startOf(i) * timescale) <= 1, `frame ${i} starts at ${start / timescale}, not ${startOf(i)}`));
  assert.ok(Math.abs(duration - startOf(count) * timescale) <= 1);
  if (!hasFfmpeg) return;
  const { packets, streams } = probe(save(file));
  packets.forEach(({ pts_time }, i) => assert.ok(Math.abs(pts_time - startOf(i)) < 1e-4, `ffprobe: frame ${i} at ${pts_time}`));
  assert.ok(Math.abs(streams[0].duration - startOf(count)) < 1e-3);
}

for (const [name, encode] of Object.entries(ENCODERS)) {
  describe(name, () => {
    for (const frameRate of [1, 24, 30, 60, 144, 23.976, 29.97, 59.94, 0.5]) {
      test(`${frameRate} frames per second`, async () => checkStarts(await encode({ frameRate }, make(100)), 100, i => i / frameRate));
    }

    test("frameRate changed after initialize retimes every frame (issue #10)", async () => {
      for (const frameRate of [12, 29.97, 60]) {
        const file = await encode({ frameRate: 30 }, make(45), encoder => { encoder.frameRate = frameRate; });
        checkStarts(file, 45, i => i / frameRate);
      }
    });

    test("a duration of its own for every frame", async () => {
      const durations = Array.from({ length: 30 }, (_, i) => [0.5, 1 / 60, 0.1, 1 / 3, 2][i % 5]);
      const starts = durations.reduce((all, duration) => [...all, all.at(-1) + duration], [0]);
      checkStarts(await encode({}, make(30, i => durations[i])), 30, i => starts[i]);
    });

    test("frames without a duration follow frameRate, and the others do not", async () => {
      const file = await encode({ frameRate: 30 }, make(20, i => (i % 2 ? 0.25 : undefined)), encoder => { encoder.frameRate = 10; });
      checkStarts(file, 20, i => Math.ceil(i / 2) * 0.1 + Math.floor(i / 2) * 0.25);
    });
  });
}
