// Runs in the page. A scene of flat rectangles can be drawn exactly by every kind of canvas and
// also computed, so files made from any source can be compared byte for byte.
/** Tests may change the size before they use anything else in here. */
export const scene = { width: 320, height: 180, frames: 8 };

/** [x, y, width, height, [r, g, b]] with the origin at the top left. */
const rectangles = i => [
  [0, 0, scene.width, scene.height, [20, 40, 60]],
  [0, 0, 80, 60, [0xe4, 0x3e, 0x3e]],
  [80, 0, 80, 60, [0, 255, 0]],
  [160, 0, 80, 60, [0, 0, 255]],
  [240, 0, 80, 60, [255, 255, 0]],
  [10 + i * 20, 70 + i * 6, 64, 48, [255, 255 - i * 20, i * 30]],
  // Unlike what is next to them, as these are repeated if the size is odd.
  [scene.width - 1, 0, 1, scene.height, [i * 30, 220, 90]],
  [0, scene.height - 1, scene.width, 1, [240, 90, 255 - i * 30]],
];

/** The scene as raw RGBA. */
export function expected(i) {
  const { width, height } = scene;
  const pixels = new Uint32Array(width * height);
  for (const [left, top, w, h, color] of rectangles(i)) {
    const [pixel] = new Uint32Array(Uint8Array.of(...color, 255).buffer);
    for (let y = top; y < top + h; ++y) pixels.fill(pixel, y * width + left, y * width + left + w);
  }
  return new Uint8ClampedArray(pixels.buffer);
}

export const paint = {
  "2d"(context, i) {
    for (const [x, y, w, h, color] of rectangles(i)) {
      context.fillStyle = `rgb(${color})`;
      context.fillRect(x, y, w, h);
    }
  },
  webgl(gl, i) {
    gl.enable(gl.SCISSOR_TEST);
    for (const [x, y, w, h, color] of rectangles(i)) {
      gl.scissor(x, scene.height - y - h, w, h);
      gl.clearColor(...color.map(value => value / 255), 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    }
  },
};
paint.webgl2 = paint.webgl;

export function createCanvas(kind, width = scene.width, height = scene.height) {
  return kind === "offscreen" ? new OffscreenCanvas(width, height) : Object.assign(document.createElement("canvas"), { width, height });
}

/** Low quantization, so that small differences between sources are not hidden. */
const SETTINGS = { quantizationParameter: 12, groupOfPictures: 3 };

export async function encodeSync(addFrame, { frames = scene.frames, ...settings } = {}) {
  const encoder = Object.assign(await HME.createH264MP4Encoder(), { width: scene.width, height: scene.height }, SETTINGS, settings);
  encoder.initialize();
  for (let i = 0; i < frames; ++i) await addFrame(encoder, i);
  const file = encoder.finalize();
  encoder.delete();
  return file;
}

export async function encodeWorker(addFrame, { frames = scene.frames, ...settings } = {}) {
  const encoder = await HME.createH264MP4WorkerEncoder({ width: scene.width, height: scene.height, workers: 2, ...SETTINGS, ...settings });
  try {
    for (let i = 0; i < frames; ++i) await addFrame(encoder, i);
    return await encoder.finalize();
  } finally {
    encoder.delete();
  }
}

export const same = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);

/** The file that raw pixels give, which every other source must match. An odd size is made even here, and not by the library. */
export function reference(settings) {
  const [width, height] = [scene.width + (scene.width % 2), scene.height + (scene.height % 2)];
  return encodeSync((encoder, i) => {
    const pixels = new Uint32Array(expected(i).buffer);
    const repeated = new Uint32Array(width * height);
    for (let y = 0; y < height; ++y) {
      const row = pixels.subarray(Math.min(y, scene.height - 1) * scene.width).subarray(0, scene.width);
      repeated.fill(row.at(-1), y * width, (y + 1) * width).set(row, y * width);
    }
    encoder.addFrameRgba(repeated.buffer);
  }, { width, height, ...settings });
}

/** Binary data for page.evaluate, which only returns JSON. */
export function toBase64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(text);
}

/** Plays a file in a <video> and returns the pixels at `points` of frame `i`, or an error text. */
export async function playBack(file, { width, height, time, points }) {
  const video = Object.assign(document.createElement("video"), { muted: true, playsInline: true, preload: "auto" });
  video.src = URL.createObjectURL(new Blob([file], { type: "video/mp4" }));
  document.body.append(video);
  try {
    const event = name => new Promise((resolve, reject) => {
      video.addEventListener(name, resolve, { once: true });
      video.addEventListener("error", () => reject(new Error(`video error ${video.error?.code}: ${video.error?.message}`)), { once: true });
      setTimeout(() => reject(new Error(`The video never fired ${name}`)), 30000);
    });
    await event("loadeddata");
    const seeked = event("seeked");
    video.currentTime = time;
    await seeked;
    await new Promise(resolve => setTimeout(resolve, 200));
    const context = createCanvas("dom", width, height).getContext("2d", { willReadFrequently: true });
    context.drawImage(video, 0, 0);
    return { size: [video.videoWidth, video.videoHeight], duration: video.duration, pixels: points.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data].slice(0, 3)) };
  } catch (error) {
    return { error: error.message };
  } finally {
    video.remove();
  }
}
