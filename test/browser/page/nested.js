// The library inside a worker of the page's own, with an OffscreenCanvas.
import * as HME from "/package/dist/index.mjs";
import { paint, encodeSync, encodeWorker, scene } from "/page/helpers.js";

globalThis.HME = HME;
try {
  const canvas = new OffscreenCanvas(scene.width, scene.height);
  const context = canvas.getContext("2d");
  const draw = i => paint["2d"](context, i);
  postMessage({
    sync: await encodeSync((encoder, i) => { draw(i); encoder.addFrameCanvas(canvas); }),
    worker: await encodeWorker(async (encoder, i) => { draw(i); await encoder.addFrame(canvas); }),
  });
} catch (error) {
  postMessage({ error: String(error?.stack ?? error) });
}
