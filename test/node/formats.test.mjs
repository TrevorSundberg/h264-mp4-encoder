// What a decoder sees: pixel formats, colors, sizes, speeds and bitrates.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode, needsFfmpeg, pixelAt, probe, psnr, save } from "../support/ffmpeg.mjs";
import { COLORS, pattern, patterns, stripes, yuvToRgb } from "../support/frames.mjs";
import { HME } from "../support/package.mjs";

async function encode(settings, frames, format = "rgba") {
  const encoder = Object.assign(await HME.createH264MP4Encoder(), settings);
  encoder.initialize();
  for (const frame of frames) encoder.addFrame(frame, format);
  const file = encoder.finalize();
  encoder.delete();
  return file;
}

describe("colors", needsFfmpeg, () => {
  const [width, height] = [640, 64];
  for (const colorSpace of ["bt709", "bt601"]) {
    for (const format of ["rgba", "bgra", "i420", "nv12"]) {
      test(`${format} as ${colorSpace}`, async () => {
        // Fine quantization, so that what remains is the error of the conversion.
        const path = save(await encode({ width, height, colorSpace, quantizationParameter: 15 }, [stripes(width, height, format, colorSpace)], format));
        const [stream] = probe(path).streams;
        assert.equal(stream.color_space, colorSpace === "bt709" ? "bt709" : "smpte170m");
        assert.equal(stream.color_range, "tv");
        assert.equal(stream.pix_fmt, "yuv420p");
        const [frame] = decode(path, width, height);
        COLORS.forEach((color, i) => {
          const actual = yuvToRgb(pixelAt(frame, width, height, i * 64 + 32, 32), colorSpace);
          actual.forEach((value, channel) => assert.ok(Math.abs(value - color[channel]) <= 2, `${color} became ${actual.map(Math.round)}`));
        });
      });
    }
  }
});

test("every size, including those that need cropping", needsFfmpeg, async () => {
  for (const [width, height] of [[2, 2], [2, 64], [64, 2], [16, 16], [18, 34], [30, 14], [126, 98], [130, 66], [642, 362]]) {
    const frames = patterns(width, height, 4);
    const path = save(await encode({ width, height, quantizationParameter: 20 }, frames));
    const [stream] = probe(path).streams;
    assert.deepEqual([stream.width, stream.height], [width, height]);
    assert.equal(decode(path, width, height).length, 4, `${width}x${height}`);
  }
});

test("every speed decodes to nearly the source, with and without denoising", needsFfmpeg, async () => {
  const [width, height] = [176, 144];
  const luma = Array.from({ length: 12 }, (_, i) => {
    const rgba = pattern(width, height, i);
    const yuv = new Uint8Array((width * height * 3) / 2).fill(128);
    for (let at = 0; at < width * height; ++at) yuv[at] = 16 + (rgba[at * 4 + 1] * 219) / 255;
    return yuv;
  });
  for (let speed = 0; speed <= 10; ++speed) {
    for (const temporalDenoise of speed < 2 ? [false, true] : [false]) {
      const decoded = decode(save(await encode({ width, height, speed, temporalDenoise, quantizationParameter: 20 }, luma, "i420")), width, height);
      assert.equal(decoded.length, 12);
      decoded.forEach((frame, i) => {
        const quality = psnr(frame, luma[i]);
        assert.ok(quality > (temporalDenoise ? 25 : 35), `speed ${speed}, denoise ${temporalDenoise}, frame ${i}: ${quality.toFixed(1)} dB`);
      });
    }
  }
});

test("a lower quantizationParameter means a larger file, and kbps is met", async () => {
  const [width, height] = [320, 240];
  const frames = patterns(width, height, 60);
  const sizes = [];
  for (const quantizationParameter of [10, 25, 40, 51]) sizes.push((await encode({ width, height, quantizationParameter }, frames)).length);
  assert.deepEqual(sizes, [...sizes].sort((a, b) => b - a));
  // With only key frames, too, which need more to look like anything.
  for (const [kbps, groupOfPictures] of [[500, 20], [1500, 20], [3000, 1], [8000, 1]]) {
    const actual = ((await encode({ width, height, kbps, groupOfPictures }, frames)).length * 8) / 1000 / 2; // Two seconds.
    assert.ok(actual > kbps * 0.6 && actual < kbps * 1.4, `${actual.toFixed(0)} instead of ${kbps} kbps with groups of ${groupOfPictures}`);
  }
});
