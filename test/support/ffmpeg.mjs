// Checks files with ffmpeg, an independent decoder. Tests skip these checks if it is missing.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const exists = name => !spawnSync(name, ["-version"], { stdio: "ignore" }).error;
export const hasFfmpeg = exists("ffmpeg") && exists("ffprobe");
/** Options for a test that is only about what ffmpeg says. */
export const needsFfmpeg = hasFfmpeg ? {} : { skip: "ffmpeg and ffprobe are not on the PATH" };

const directory = mkdtempSync(join(tmpdir(), "hme-files-"));
process.on("exit", () => rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
let count = 0;

export function save(bytes, extension = "mp4") {
  const path = join(directory, `${++count}.${extension}`);
  writeFileSync(path, bytes);
  return path;
}

const run = (name, args) => {
  const { status, stdout, stderr } = spawnSync(name, ["-v", "warning", ...args], { maxBuffer: 1 << 30 });
  assert.equal(stderr.toString(), "", `${name} ${args.join(" ")}`);
  assert.equal(status, 0);
  return stdout;
};

/** Raw output of ffmpeg, which must not print a single warning. */
export const ffmpeg = (path, ...args) => run("ffmpeg", ["-xerror", "-i", path, ...args, "pipe:1"]);

/** Streams, format and packets (with the MD5 of their data). */
export const probe = path =>
  JSON.parse(run("ffprobe", ["-of", "json", "-show_streams", "-show_format", "-show_packets", "-show_data_hash", "md5", path]));

/** Decodes every frame to I420. */
export function decode(path, width, height) {
  const raw = ffmpeg(path, "-map", "0:v:0", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo");
  const size = (width * height * 3) / 2;
  assert.equal(raw.length % size, 0, "The decoder returned part of a frame");
  return Array.from({ length: raw.length / size }, (_, i) => raw.subarray(i * size, (i + 1) * size));
}

/** [y, u, v] at a pixel of an I420 frame. */
export const pixelAt = (frame, width, height, x, y) => {
  const chroma = Math.floor(y / 2) * (width / 2) + Math.floor(x / 2);
  return [frame[y * width + x], frame[width * height + chroma], frame[(width * height * 5) / 4 + chroma]];
};

/** The sound of a file as 16-bit samples. Warnings are allowed: raw ADTS files always cause one. */
export const decodeAudio = path => execFileSync("ffmpeg", ["-v", "error", "-i", path, "-map", "0:a:0", "-f", "s16le", "pipe:1"], { maxBuffer: 1 << 28 });

/** Peak signal to noise ratio, in dB, between two arrays of samples. */
export function psnr(a, b) {
  assert.equal(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < a.length; ++i) sum += (a[i] - b[i]) ** 2;
  return sum ? 10 * Math.log10((255 * 255 * a.length) / sum) : Infinity;
}
