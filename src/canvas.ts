// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Everything here blends transparent parts with black, as a video cannot be transparent.
import type { CanvasLike } from "./types.js";

type Context2D = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

/** Reused canvases: one that is read back, and one that stays on the GPU. */
const scratch: { cpu?: Context2D; gpu?: Context2D } = {};

const draw = <T>(place: "cpu" | "gpu", image: CanvasImageSource, width: number, height: number, read: (context: Context2D) => T): T => {
  let context = scratch[place];
  if (!context || context.canvas.width !== width || context.canvas.height !== height) {
    const canvas: CanvasLike =
      typeof OffscreenCanvas === "undefined" ? Object.assign(document.createElement("canvas"), { width, height }) : new OffscreenCanvas(width, height);
    context = scratch[place] = canvas.getContext("2d", { alpha: false, willReadFrequently: place === "cpu" }) as Context2D;
  }
  // Black, over the previous image. The "copy" operator would do without, but keeps the
  // transparency in WebKit.
  context.fillRect(0, 0, width, height);
  context.drawImage(image, 0, 0);
  try {
    return read(context);
  } catch (error) {
    scratch[place] = undefined; // Tainted by an image of another origin, forever.
    throw error;
  }
};

/** The RGBA pixels of any image. */
export const readPixels = (image: CanvasImageSource, width: number, height: number): Uint8ClampedArray =>
  draw("cpu", image, width, height, context => context.getImageData(0, 0, width, height).data);

/** An opaque VideoFrame of any image, for a worker to read back. */
export const flatten = (image: CanvasImageSource, width: number, height: number): VideoFrame =>
  draw("gpu", image, width, height, ({ canvas }) => new VideoFrame(canvas, { timestamp: 0, alpha: "discard" }));

/** Null if the canvas has a WebGL, WebGPU or bitmaprenderer context, or if a worker draws on it. */
export const get2d = (canvas: CanvasLike): Context2D | null => {
  try {
    return canvas.getContext("2d") as Context2D | null;
  } catch {
    return null; // After transferControlToOffscreen.
  }
};

const blendWithBlack = (pixels: Uint8ClampedArray): void => {
  const words = new Uint32Array(pixels.buffer);
  // Nearly every frame is opaque. This finds out in half the time of testing pixel by pixel.
  let all = -1;
  for (let i = 0; i < words.length; ++i) all &= words[i];
  if (all >>> 24 === 255) return;
  for (let at = 0; at < pixels.length; at += 4) {
    const alpha = pixels[at + 3];
    for (let channel = at; channel < at + 3; ++channel) pixels[channel] = (pixels[channel] * alpha) / 255;
  }
};

/** The current pixels of a canvas, whatever kind of context it has. */
export const grabCanvas = (canvas: CanvasLike, width: number, height: number): Uint8ClampedArray => {
  if (canvas.width !== width || canvas.height !== height) {
    throw new RangeError(`The canvas is ${canvas.width}x${canvas.height}, but the video is ${width}x${height}`);
  }
  const context = get2d(canvas) as CanvasRenderingContext2D | null;
  const attributes = context?.getContextAttributes?.();
  // Calling getImageData on a canvas that lives on the GPU makes Chromium move it to the CPU for
  // good after two frames, and all drawing on it is slower from then on. Copying it does not.
  const isAccelerated = "userAgentData" in navigator && !attributes?.willReadFrequently;
  if (!context || isAccelerated) return readPixels(canvas, width, height);
  const pixels = context.getImageData(0, 0, width, height).data;
  if (attributes?.alpha !== false) blendWithBlack(pixels);
  return pixels;
};
