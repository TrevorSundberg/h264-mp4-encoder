// A small app. The tests replace the package name to try each entry point.
import { createH264MP4Encoder, createH264MP4WorkerEncoder } from "h264-mp4-encoder";

const [width, height] = [320, 180];
const canvas = Object.assign(document.createElement("canvas"), { width, height });
const context = canvas.getContext("2d", { willReadFrequently: true });
const draw = i => {
  context.fillStyle = "#123456";
  context.fillRect(0, 0, width, height);
  context.fillStyle = "#E43E3E";
  context.fillRect(i * 9, i * 5, 60, 40);
};

/** The size of a file from the backend "webgpu", or why there is none. Undefined without a graphics card. */
async function useShaders() {
  if (!(await navigator.gpu?.requestAdapter())) return;
  try {
    const encoder = await createH264MP4WorkerEncoder({ width, height, backend: "webgpu" });
    for (let i = 0; i < 25; ++i) {
      draw(i);
      await encoder.addFrame(canvas);
    }
    const { length } = await encoder.finalize();
    encoder.delete();
    return length;
  } catch (error) {
    return error.message;
  }
}

async function run() {
  const encoder = await createH264MP4Encoder();
  Object.assign(encoder, { width, height, groupOfPictures: 5 });
  encoder.initialize();
  for (let i = 0; i < 25; ++i) {
    draw(i);
    encoder.addFrameCanvas(canvas);
  }
  const sync = encoder.finalize();
  encoder.delete();

  const parallel = await createH264MP4WorkerEncoder({ width, height, groupOfPictures: 5, workers: 2 });
  for (let i = 0; i < 25; ++i) {
    draw(i);
    await parallel.addFrame(canvas);
  }
  const worker = await parallel.finalize();
  parallel.delete();
  return { sync: sync.length, worker: worker.length, same: sync.every((value, i) => value === worker[i]), shaders: await useShaders() };
}

run().catch(error => ({ error: String(error) })).then(result => { window.result = result; });
