// A CommonJS consumer.
import HME = require("h264-mp4-encoder");
import { createH264MP4WorkerEncoder } from "h264-mp4-encoder";
import "h264-mp4-encoder/webgpu";

async function main(): Promise<void> {
  const encoder: HME.H264MP4Encoder = await HME.createH264MP4Encoder();
  encoder.width = 64;
  encoder.height = 48;
  encoder.initialize();
  encoder.addFrameYuv(new Uint8Array((64 * 48 * 3) / 2));
  encoder.addAudio({ data: new Float32Array(480), sampleRate: 48000, numberOfChannels: 1 });
  // @ts-expect-error: a number is not a frame
  if (Date.now() < 0) encoder.addFrameRgba(5);
  const parallel = await createH264MP4WorkerEncoder({ width: 64, height: 48, workers: 1 });
  await parallel.addFrame({ data: new Uint8Array((64 * 48 * 3) / 2), format: "i420" });
  await parallel.addAudio({ data: new Float32Array(480), sampleRate: 48000, numberOfChannels: 1 });
  const files: Uint8Array[] = [encoder.finalize(), await parallel.finalize()];
  if (files[0].length !== files[1].length) throw new Error("The files differ");
  parallel.delete();
  encoder.delete();
  console.log("ok");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
declare const process: { exitCode: number };
