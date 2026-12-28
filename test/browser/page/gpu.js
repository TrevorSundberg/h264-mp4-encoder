// Runs in the page. Makes the library convert canvases on the GPU early, watches it, and breaks it.
import { createCanvas, encodeWorker } from "/page/helpers.js";

/** The smallest size that is converted on the GPU. */
export const size = { width: 640, height: 360 };

/** Why this browser does not convert canvases in a worker, or undefined. */
export async function whyNoConverter() {
  if (!("userAgentData" in navigator)) return "only used in Chromium";
  const gl = new OffscreenCanvas(1, 1).getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  if (!gl) return "no WebGL2 on a real GPU";
  const adapter = await navigator.gpu?.requestAdapter();
  return !adapter || adapter.info.isFallbackAdapter ? "no WebGPU on a real GPU" : undefined;
}

/** Why this browser does not convert WebGL2 canvases inside their own context, or undefined. */
export function whyNoPageContext() {
  if (typeof VideoFrame !== "undefined" && !navigator.userAgent.includes(" Gecko/")) return "only used in Firefox, and without VideoFrame";
  return document.createElement("canvas").getContext("webgl2") ? undefined : "no WebGL2";
}

/** Why this browser does not send canvases to the workers as an ImageBitmap, or undefined. */
export const whyNoSnapshots = () => (typeof VideoFrame !== "undefined" && navigator.userAgent.includes(" Gecko/") ? undefined : "only used in Firefox");

/** Replaces a method of a class until the returned function is called. */
export function replace(prototype, name, create) {
  const original = prototype[name];
  prototype[name] = create(original);
  return () => { prototype[name] = original; };
}

/** Counts the calls of a method until the returned function is called, which returns the count. */
export function count(prototype, name) {
  let calls = 0;
  const restore = replace(prototype, name, original => function (...parameters) { ++calls; return original.apply(this, parameters); });
  return () => { restore(); return calls; };
}

const source = await (await fetch("/package/dist/worker.js")).text();
const PATIENCE = "60*1920*1080";
if (source.split(PATIENCE).length !== 2) throw new Error("The patience is no longer found in the worker");

/**
 * The script of the workers. By their clocks, reading a canvas takes the next of `copyTimes`, or the
 * last one. `patience` is how many frames of 640x360 WebGL2 has to convert before WebGPU is asked
 * for. Every converted frame says which of the two it is from. `change` runs first, inside the
 * worker. With `onFrame(converter, index, act)`, it can do something right before a converter starts
 * with a frame.
 */
const createScript = (change, patience, copyTimes) => URL.createObjectURL(new Blob([`
  const now = performance.now.bind(performance);
  let ahead = 0;
  performance.now = () => now() + ahead;
  const copyTimes = [${copyTimes}];
  const { copyTo } = VideoFrame.prototype;
  VideoFrame.prototype.copyTo = async function (...parameters) {
    const start = performance.now();
    const layout = await copyTo.apply(this, parameters);
    ahead += start + (copyTimes.length > 1 ? copyTimes.shift() : copyTimes[0]) - performance.now();
    return layout;
  };
  const post = self.postMessage.bind(self);
  const started = [];
  self.postMessage = (message, transfer) => post(message.type === "converted" ? { ...message, by: started.shift() } : message, transfer);
  const acts = [];
  for (const [converter, prototype, name] of [["webgl", WebGL2RenderingContext.prototype, "texSubImage2D"], ["webgpu", GPUQueue.prototype, "copyExternalImageToTexture"]]) {
    const original = prototype[name];
    let frame = 0;
    prototype[name] = function (...parameters) {
      started.push(converter);
      const index = frame++;
      acts.filter(act => act.converter === converter && act.index === index).forEach(({ act }) => act(this));
      return original.apply(this, parameters);
    };
  }
  const { createComputePipelineAsync } = GPUDevice.prototype;
  GPUDevice.prototype.createComputePipelineAsync = async function (...parameters) {
    const pipeline = await createComputePipelineAsync.apply(this, parameters);
    setTimeout(() => post({ type: "upgraded" }));
    return pipeline;
  };
  (${change})((converter, index, act) => acts.push({ converter, index, act }));
  if (${patience} < 100) {
    // However slowly the frames come, hold the first ones back until there were enough.
    const { requestAdapter } = GPU.prototype;
    const { clientWaitSync } = WebGL2RenderingContext.prototype;
    WebGL2RenderingContext.prototype.clientWaitSync = function () { return this.TIMEOUT_EXPIRED; };
    GPU.prototype.requestAdapter = function (...parameters) {
      WebGL2RenderingContext.prototype.clientWaitSync = clientWaitSync;
      return requestAdapter.apply(this, parameters);
    };
  }
`, source.replace(PATIENCE, `${patience}*640*360`)], { type: "text/javascript" }));

// The converting worker outlives its last encoder by this. Except for the test of that, stop it at
// once, so that every video gets a new one, from its own script.
const LINGER = 2000;
let mayLinger = false;
const later = window.setTimeout.bind(window);
window.setTimeout = (run, delay, ...parameters) => later(run, delay === LINGER && !mayLinger ? 0 : delay, ...parameters);

/** Called with the type of each message from any worker. */
const listeners = [];
/** Which converter a frame is from. */
const origins = new WeakMap();

/** Frames before this one are always read back by the encoding workers. */
export const FIRST = 3;

/**
 * Like encodeWorker, but before frame FIRST, waits until the converting worker is ready for as many
 * encoders as `converters` says. Returns the file, `ways`: how each frame came to the encoding
 * workers ("frame", "webgl", "webgpu" or a pixel format), `pixels` of the converted ones, the types
 * of all messages `sent` to the encoding workers, and all `threads`. `addFrame` also gets a promise
 * that WebGPU has taken over.
 */
export async function encodeOnGpu(addFrame, { change = () => {}, patience = 1e6, copyTimes = [1000], converters = 1, linger = false, frames = 8, ...settings } = {}) {
  mayLinger = linger;
  const [ways, pixels, sent, threads] = [[], [], [], []];
  const seen = (type, times) => new Promise(resolve => listeners.push(message => message === type && !--times && resolve()));
  const opened = converters ? seen("opened", converters) : new Promise(resolve => later(resolve, 200));
  const upgraded = seen("upgraded", 1);
  const script = createScript(change, patience, copyTimes);
  const worker = () => {
    const thread = new Worker(script);
    threads.push(thread);
    thread.addEventListener("message", ({ data: { type, by, data } }) => {
      if (by && data) origins.set(data, by);
      later(() => listeners.forEach(listener => listener(type))); // After the library's own reaction.
    });
    thread.postMessage = (message, transfer) => {
      thread.isConverter ||= message.type === "open";
      if (!thread.isConverter) sent.push(message.type);
      if (message.type === "frame") {
        const { data, format } = message.source;
        ways[message.index] = !data ? "frame" : origins.get(data) ?? format;
        if (origins.has(data)) pixels[message.index] = new Uint8Array(data.slice());
      }
      Worker.prototype.postMessage.call(thread, message, transfer);
    };
    thread.terminate = () => {
      thread.isTerminated = true;
      Worker.prototype.terminate.call(thread);
    };
    return thread;
  };
  const file = await encodeWorker(async (encoder, i) => {
    if (i === FIRST) await opened;
    await addFrame(encoder, i, upgraded);
  }, { worker, maxQueuedFrames: 0, frames, ...size, ...settings });
  await new Promise(resolve => later(resolve, 5));
  return { file, ways, pixels, sent, threads };
}

const MATRICES = {
  bt601: [[8414, 16520, 3208], [-4857, -9535, 14392], [14392, -12052, -2340]],
  bt709: [[5983, 20127, 2032], [-3298, -11094, 14392], [14392, -13072, -1320]],
};
/** What native/hme_color.c makes of these RGBA pixels. The last column or row of an odd size counts twice. */
export function toYuv(pixels, width, height, colorSpace = "bt709") {
  const [y, u, v] = MATRICES[colorSpace];
  const yuv = new Uint8Array(width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2));
  for (let i = 0; i < width * height; ++i) {
    yuv[i] = (pixels[i * 4] * y[0] + pixels[i * 4 + 1] * y[1] + pixels[i * 4 + 2] * y[2] + (16 << 15) + (1 << 14)) >> 15;
  }
  let next = width * height;
  for (const row of [u, v]) {
    for (let line = 0; line < height; line += 2) {
      for (let x = 0; x < width; x += 2) {
        let sum = (128 << 17) + (1 << 16);
        const [right, below] = [x + 1 < width ? 1 : 0, line + 1 < height ? width : 0];
        for (const pixel of [0, right, below, below + right]) {
          const at = (line * width + x + pixel) * 4;
          sum += pixels[at] * row[0] + pixels[at + 1] * row[1] + pixels[at + 2] * row[2];
        }
        yuv[next++] = sum >> 17;
      }
    }
  }
  return yuv;
}

/** Numbers from 0 to 1 that are the same every time. */
export function createRandom(seed) {
  let state = seed + 1;
  return () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return (state >> 8) / 0x7fffff;
  };
}

/** Covers a canvas of any type with rectangles of random colors, whose edges fall on odd pixels too. */
export function paintNoise(context, i) {
  const { width, height } = context.canvas;
  const random = createRandom(i);
  for (let k = 0; k < 600; ++k) {
    const box = [Math.floor(random() * width), Math.floor(random() * height), 1 + Math.floor(random() * 40), 1 + Math.floor(random() * 30)];
    const color = Array.from({ length: 3 }, () => Math.floor(random() * 256));
    if (!k) box.splice(0, 4, 0, 0, width, height);
    if ("fillRect" in context) {
      context.fillStyle = `rgb(${color})`;
      context.fillRect(...box);
    } else {
      context.enable(context.SCISSOR_TEST);
      context.scissor(...box);
      context.clearColor(...color.map(value => value / 255), 1);
      context.clear(context.COLOR_BUFFER_BIT);
    }
  }
}

/** The pixels of a canvas on a black background, without any help from the GPU. */
export function onBlack(canvas) {
  const { width, height } = canvas;
  const context = createCanvas("dom", width, height).getContext("2d", { willReadFrequently: true, alpha: false });
  context.drawImage(canvas, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}
