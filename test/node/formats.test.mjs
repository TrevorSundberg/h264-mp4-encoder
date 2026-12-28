// What a decoder sees: pixel formats, colors, sizes, speeds and bitrates.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { decode, needsFfmpeg, pixelAt, probe, psnr, save } from "../support/ffmpeg.mjs";
import { COLORS, noise, pattern, patterns, reorder, stripes, yuvToRgb } from "../support/frames.mjs";
import { videoTrack } from "../support/mp4.mjs";
import { HME, resolveUrl } from "../support/package.mjs";

/** The build without SIMD, compiled only once. */
const scalar = WebAssembly.compile(readFileSync(new URL(resolveUrl("h264-mp4-encoder/scalar.wasm"))));

async function encode(settings, frames, format = "rgba", options) {
  const encoder = Object.assign(await HME.createH264MP4Encoder(options), settings);
  encoder.initialize();
  for (const frame of frames) encoder.addFrame(frame, format);
  const file = encoder.finalize();
  encoder.delete();
  return file;
}

describe("colors", needsFfmpeg, () => {
  const [width, height] = [640, 64];
  for (const colorSpace of ["bt709", "bt601"]) {
    for (const format of ["rgba", "bgra", "rgb", "bgr", "i420", "nv12"]) {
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

test("all orders of the same colors give the same file, at every width", async () => {
  const wasm = await scalar;
  // SIMD converts 16 pixels at once, and the rest one by one.
  for (const [width, height] of [...Array.from({ length: 34 }, (_, i) => [i + 1, 3]), [176, 144], [201, 77]]) {
    const settings = { width, height, quantizationParameter: 12, colorSpace: width % 2 ? "bt709" : "bt601" };
    const rgba = Array.from({ length: 3 }, (_, i) => noise(width * height * 4, i + width));
    const expected = await encode(settings, rgba, "rgba");
    for (const format of ["bgra", "rgb", "bgr"]) {
      const frames = rgba.map(frame => reorder(frame, format));
      assert.deepEqual(await encode(settings, frames, format), expected, `${format}, ${width}x${height}`);
      assert.deepEqual(await encode(settings, frames, format, { wasm }), expected, `${format}, ${width}x${height}, without SIMD`);
    }
  }
});

test("every size, including those that need cropping", needsFfmpeg, async () => {
  for (const [width, height] of [[2, 2], [2, 64], [64, 2], [16, 16], [18, 34], [30, 14], [126, 98], [130, 66], [642, 362], [1, 1], [1, 64], [17, 2], [31, 33], [641, 361]]) {
    const frames = patterns(width, height, 4);
    const path = save(await encode({ width, height, quantizationParameter: 20 }, frames));
    const [stream] = probe(path).streams;
    const even = [width + (width % 2), height + (height % 2)];
    assert.deepEqual([stream.width, stream.height], even);
    assert.equal(decode(path, ...even).length, 4, `${width}x${height}`);
  }
});

describe("odd sizes: the last column and row are repeated, and nothing else changes", () => {
  /** An image whose last column and row appear twice if the size is odd. */
  const extend = (data, width, height, bytes) => {
    const [columns, rows] = [width + (width % 2), height + (height % 2)];
    const result = new Uint8Array(columns * rows * bytes);
    for (let y = 0; y < rows; ++y) {
      for (let x = 0; x < columns; ++x) {
        const from = (Math.min(y, height - 1) * width + Math.min(x, width - 1)) * bytes;
        result.set(data.subarray(from, from + bytes), (y * columns + x) * bytes);
      }
    }
    return result;
  };
  const encodeInWorkers = async (settings, frames, format) => {
    const encoder = await HME.createH264MP4WorkerEncoder({ workers: 2, ...settings });
    for (const data of frames) await encoder.addFrame({ data, format });
    const file = await encoder.finalize();
    encoder.delete();
    return file;
  };
  for (const [width, height] of [[1, 1], [35, 20], [48, 33], [175, 99]]) {
    test(`${width}x${height}`, async () => {
      const even = { width: width + (width % 2), height: height + (height % 2) };
      for (const format of ["rgba", "bgra", "rgb", "bgr", "i420", "nv12"]) {
        const isRgb = format !== "i420" && format !== "nv12";
        const chroma = (even.width * even.height) / 2;
        const frames = Array.from({ length: 4 }, (_, i) => (isRgb ? reorder(pattern(width, height, i), format) : noise(width * height + chroma, i + 1)));
        const padded = frames.map(frame => {
          if (isRgb) return extend(frame, width, height, format.length);
          return Uint8Array.from([...extend(frame.subarray(0, width * height), width, height, 1), ...frame.subarray(width * height)]);
        });
        const settings = { width, height, groupOfPictures: 2, quantizationParameter: 24 };
        const expected = await encode({ ...settings, ...even }, padded, format);
        const { width: columns, height: rows } = videoTrack(expected);
        assert.deepEqual([columns, rows], [even.width, even.height]);
        assert.deepEqual(await encode(settings, frames, format), expected, format);
        assert.deepEqual(await encodeInWorkers(settings, frames, format), expected, `${format} in workers`);
        assert.deepEqual(await encode({ ...settings, temporalDenoise: true }, frames, format), await encode({ ...settings, ...even, temporalDenoise: true }, padded, format), `${format} with denoising`);
        const wasm = await scalar;
        assert.deepEqual(await encode(settings, frames, format, { wasm }), expected, `${format} without SIMD`);
      }
    });
  }

  test("a frame of another size is refused", async () => {
    const encoder = Object.assign(await HME.createH264MP4Encoder(), { width: 33, height: 17 });
    encoder.initialize();
    assert.throws(() => encoder.addFrame(new Uint8Array((34 * 18 * 3) / 2), "i420"), { name: "RangeError", message: "A 33x17 i420 frame has 867 bytes, not 918" });
    assert.throws(() => encoder.addFrame(new Uint8Array(34 * 17 * 4), "rgba"), { name: "RangeError", message: "A 33x17 rgba frame has 2244 bytes, not 2312" });
    // As they come from a BMP file, whose rows end at multiples of 4 bytes.
    assert.throws(() => encoder.addFrame(new Uint8Array(100 * 17), "bgr"), { name: "RangeError", message: "A 33x17 bgr frame has 1683 bytes, not 1700" });
    encoder.delete();
  });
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
