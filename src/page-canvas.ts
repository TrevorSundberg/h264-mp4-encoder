// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Better ways to capture a canvas in Firefox, and in browsers without VideoFrame. There, `new
// VideoFrame(canvas)` or getImageData make the page wait for a copy of all pixels from the GPU.
//
// A WebGL2 canvas is converted inside its own context instead. That belongs to the page, which may
// rely on all of its state, so everything that changes here is put back. Nothing here causes a GL
// error, and getError is not called, because it would take an error away from the page.
import { get2d } from "./canvas.js";
import type { Captured } from "./protocol.js";
import type { CanvasLike, ColorSpace } from "./types.js";
import { createGlConverter, untilReady, type GlConverter } from "./webgl.js";

type GL = WebGL2RenderingContext;

/** Frames of a canvas that are converted at the same time, if the caller does not wait for each. */
const SLOTS = 3;
/** Canvases per encoder that are converted. Each takes about 9 bytes per pixel on the GPU. */
const MAX_CANVASES = 4;
/** Smaller ones are copied sooner than the GPU answers. */
const MIN_PIXELS = 640 * 360;

/**
 * Drawing now would be counted by a query, or recorded by transform feedback. And a program that was
 * deleted, or that no longer links, is gone once another one is used.
 */
const isBusy = (gl: GL): boolean => {
  const program: WebGLProgram | null = gl.getParameter(gl.CURRENT_PROGRAM);
  return (
    // Firefox answers this only after a wait, so ask only where it is possible.
    (program && gl.getProgramParameter(program, gl.TRANSFORM_FEEDBACK_VARYINGS) && gl.getParameter(gl.TRANSFORM_FEEDBACK_ACTIVE)) ||
    gl.getQuery(gl.ANY_SAMPLES_PASSED, gl.CURRENT_QUERY) ||
    gl.getQuery(gl.ANY_SAMPLES_PASSED_CONSERVATIVE, gl.CURRENT_QUERY) ||
    (program && (gl.getProgramParameter(program, gl.DELETE_STATUS) || !gl.getProgramParameter(program, gl.LINK_STATUS)))
  );
};

/** Runs `work` ready to read the canvas and to draw, with texture unit 0 active, and restores the state. */
const undisturbed = <T>(gl: GL, work: () => T): T => {
  const get = (name: number) => gl.getParameter(name);
  const enabled = [gl.SCISSOR_TEST, gl.CULL_FACE, gl.RASTERIZER_DISCARD].filter(name => gl.isEnabled(name));
  const packing = [gl.PACK_ROW_LENGTH, gl.PACK_SKIP_PIXELS, gl.PACK_SKIP_ROWS].map(name => [name, get(name)]).filter(([, value]) => value);
  const mask: [boolean, boolean, boolean, boolean] = get(gl.COLOR_WRITEMASK);
  const isMasked = mask.includes(false);
  // With this extension, each draw buffer has a mask of its own, and colorMask would set all of them.
  const buffers = isMasked && gl.getExtension("OES_draw_buffers_indexed");
  const setMask = (...values: typeof mask) => (buffers ? buffers.colorMaskiOES(0, ...values) : gl.colorMask(...values));
  // Not in TypeScript's library yet. Without FILL, only the outline of the triangle would be drawn.
  const polygons = gl.getExtension("WEBGL_polygon_mode") as { POLYGON_MODE_WEBGL: number; FILL_WEBGL: number; polygonModeWEBGL(face: number, mode: number): void } | null;
  const polygonMode = polygons ? get(polygons.POLYGON_MODE_WEBGL) : undefined;
  const isFilled = polygonMode === polygons?.FILL_WEBGL;
  const viewport: [number, number, number, number] = get(gl.VIEWPORT);
  const program = get(gl.CURRENT_PROGRAM);
  const vertices = get(gl.VERTEX_ARRAY_BINDING);
  const pack = get(gl.PIXEL_PACK_BUFFER_BINDING);
  const drawTarget = get(gl.DRAW_FRAMEBUFFER_BINDING);
  const readTarget = get(gl.READ_FRAMEBUFFER_BINDING);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  const readBuffer = get(gl.READ_BUFFER);
  const unit = get(gl.ACTIVE_TEXTURE);
  gl.activeTexture(gl.TEXTURE0);
  const texture = get(gl.TEXTURE_BINDING_2D);
  const sampler = get(gl.SAMPLER_BINDING);

  gl.readBuffer(gl.BACK);
  gl.bindSampler(0, null);
  if (isMasked) setMask(true, true, true, true);
  if (!isFilled) polygons!.polygonModeWEBGL(gl.FRONT_AND_BACK, polygons!.FILL_WEBGL);
  enabled.forEach(name => gl.disable(name));
  packing.forEach(([name]) => gl.pixelStorei(name, 0));
  try {
    return work();
  } finally {
    packing.forEach(([name, value]) => gl.pixelStorei(name, value));
    enabled.forEach(name => gl.enable(name));
    if (isMasked) setMask(...mask);
    if (!isFilled) polygons!.polygonModeWEBGL(gl.FRONT_AND_BACK, polygonMode);
    gl.bindSampler(0, sampler);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.activeTexture(unit);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.readBuffer(readBuffer);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readTarget);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawTarget);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
    gl.bindVertexArray(vertices);
    gl.useProgram(program);
    gl.viewport(...viewport);
  }
};

/** The WebGL2 context of a canvas, or null if there is none to be had. Not in here if it may still get one. */
const contexts = new WeakMap<CanvasLike, GL | null>();
const findContext = (canvas: CanvasLike): void => {
  let context: unknown;
  try {
    context = canvas.getContext("webgl2");
  } catch {
    // A worker draws on it, after transferControlToOffscreen.
  }
  // Debugging tools may replace it by something of their own.
  contexts.set(canvas, Object.prototype.toString.call(context) === "[object WebGL2RenderingContext]" ? (context as GL) : null);
};

let scratch: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | undefined;
/** Only a canvas with a context can have content. */
const hasContent = (image: ImageBitmap): boolean => {
  scratch ??= new OffscreenCanvas(16, 16).getContext("2d", { willReadFrequently: true })!;
  scratch.clearRect(0, 0, 16, 16);
  scratch.drawImage(image, 0, 0, 16, 16);
  try {
    return scratch.getImageData(0, 0, 16, 16).data.some(value => value);
  } catch (error) {
    scratch = undefined; // Tainted by an image of another origin, forever.
    throw error;
  }
};

export interface PageCapture {
  /**
   * Captures the canvas as it is now, or returns undefined if there is no better way than the usual
   * one. Until the promise settles, the canvas needs its context. If it rejects, the frame is lost.
   */
  capture(canvas: CanvasLike): Captured | Promise<Captured> | undefined;
  destroy(): void;
}

/** `createOutput` returns a buffer for an I420 frame. */
export const createPageCapture = (width: number, height: number, colorSpace: ColorSpace, createOutput: () => ArrayBuffer): PageCapture => {
  const hasVideoFrame = typeof VideoFrame !== "undefined";
  const isFirefox = / Gecko\//.test(globalThis.navigator?.userAgent ?? "");
  const converters = new Map<GL, GlConverter | undefined>();

  const convert = (gl: GL): Captured | Promise<Captured> | undefined => {
    const { alpha, premultipliedAlpha } = gl.getContextAttributes() ?? {};
    if (gl.isContextLost() || gl.drawingBufferWidth !== width || gl.drawingBufferHeight !== height || (gl.drawingBufferColorSpace ?? "srgb") !== "srgb" || isBusy(gl)) return;
    if (converters.get(gl)?.isAlive() === false) converters.delete(gl);
    const conversion = undisturbed(gl, () => {
      if (!converters.has(gl) && converters.size < MAX_CANVASES) {
        const picture = { width, height, colorSpace, isUpsideDown: true, isTransparent: alpha && !premultipliedAlpha, isRgb: !alpha };
        converters.set(gl, createGlConverter(gl, picture, SLOTS));
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      }
      return converters.get(gl)?.start(() => gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, width, height));
    });
    if (!conversion) return;
    const read = (): Captured => {
      const data = createOutput();
      const pack = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING);
      conversion.read(data);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pack);
      return { data, format: "i420", reuse: true };
    };
    // WebKit takes two frames of the screen to say that it is ready, which is longer than reading it now.
    return hasVideoFrame ? untilReady(conversion).then(read) : read();
  };

  return {
    capture(canvas) {
      if (hasVideoFrame && !isFirefox) return;
      // The usual way without VideoFrame begins with this, too.
      if (!hasVideoFrame && !contexts.has(canvas) && !get2d(canvas)) findContext(canvas);
      const gl = contexts.get(canvas);
      const converted = gl && width * height >= MIN_PIXELS ? convert(gl) : undefined;
      if (converted || !hasVideoFrame) return converted;
      // A VideoFrame of this is made in the worker.
      return createImageBitmap(canvas).then(image => {
        try {
          if (!contexts.has(canvas) && hasContent(image)) findContext(canvas);
        } catch (error) {
          image.close();
          throw error;
        }
        return image;
      });
    },
    destroy() {
      converters.forEach(converter => converter?.destroy());
      converters.clear();
    },
  };
};
