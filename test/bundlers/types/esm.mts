// An ES module consumer. It must compile in strict mode, and it also runs.
import * as HME from "h264-mp4-encoder";
import HMEDefault from "h264-mp4-encoder";
import type { H264MP4Encoder as FromOldPath } from "h264-mp4-encoder/embuild/dist/h264-mp4-encoder";
import { createH264MP4WorkerEncoder, type FrameSource, type H264MP4Encoder, type PixelFormat, type VideoSettings, type WorkerEncoderOptions } from "h264-mp4-encoder";
import { createH264MP4Encoder as createSlim } from "h264-mp4-encoder/slim";
import "h264-mp4-encoder/webgpu";

const settings: Partial<VideoSettings> = { frameRate: 29.97, colorSpace: "bt601" };
const format: PixelFormat = "rgba";

async function sync(create: typeof HME.createH264MP4Encoder): Promise<Uint8Array> {
  const encoder: H264MP4Encoder = await create();
  Object.assign(encoder, settings, { width: 64, height: 48 });
  encoder.initialize();
  encoder.addFrameRgba(new Uint8ClampedArray(64 * 48 * 4), { duration: 0.5 });
  encoder.addFrame(new ArrayBuffer(64 * 48 * 4), format);
  const file: Uint8Array = encoder.finalize();
  const text: string = encoder.FS.readFile(encoder.outputFilename, { encoding: "utf8" });
  const same: Uint8Array = encoder.FS.readFile(encoder.outputFilename);
  if (!text.length || same.length !== file.length) throw new Error("FS and finalize disagree");
  encoder.delete();
  return file;
}

async function worker(options: Omit<WorkerEncoderOptions, "width" | "height"> = {}): Promise<Uint8Array> {
  const encoder: HME.H264MP4WorkerEncoder = await createH264MP4WorkerEncoder({ ...options, width: 64, height: 48, workers: 1 });
  encoder.addAudioTrack({ codec: "opus", sampleRate: 48000, numberOfChannels: 2 });
  await encoder.addFrame({ data: new Uint8Array(64 * 48 * 4), format });
  const file = await encoder.finalize();
  encoder.delete();
  return file;
}

/** Only compiled: these need a browser. */
export async function inBrowser(canvas: HTMLCanvasElement, bitmap: ImageBitmap, frame: VideoFrame, chunk: EncodedAudioChunk): Promise<void> {
  const encoder = await createH264MP4WorkerEncoder({ width: 2, height: 2, worker: () => new Worker("/worker.js"), wasm: new URL("https://example.com/simd.wasm") });
  const sources: FrameSource[] = [canvas, new OffscreenCanvas(2, 2), bitmap, frame, new ImageData(2, 2)];
  for (const source of sources) await encoder.addFrame(source);
  encoder.addAudioChunk(chunk);
  // @ts-expect-error: not a pixel format
  await encoder.addFrame({ data: new Uint8Array(4), format: "rgb" });
  // @ts-expect-error: read-only
  encoder.workers = 3;
}

// @ts-expect-error: width and height are required
const missing: WorkerEncoderOptions = {};
void missing;

const old: (encoder: H264MP4Encoder) => FromOldPath = encoder => encoder;
void old;

for (const file of [await sync(HME.createH264MP4Encoder), await sync(HMEDefault.createH264MP4Encoder), await sync(createSlim), await worker()]) {
  if (file.length < 500) throw new Error("The file is too short");
}
console.log("ok");
