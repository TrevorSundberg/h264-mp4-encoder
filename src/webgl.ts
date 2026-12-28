// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Converts pictures to I420 with WebGL2: a fragment shader serves as a compute shader, and its
// output comes back through a buffer, so that nobody waits for the GPU.
import { MATRICES } from "./color.js";
import type { ColorSpace } from "./types.js";

/** Black, and one half to round. Luma is then shifted by 15, and chroma, the sum of four pixels, by 17. */
export const LUMA_BIAS = (16 << 15) + (1 << 14);
export const CHROMA_BIAS = (128 << 17) + (1 << 16);

/** Bytes per row of luma in what comes back from the GPU, which works on eight pixels at once. Rows of chroma take half. */
export const strideOf = (width: number): number => Math.ceil(width / 8) * 8;

/** Rows of each plane of chroma. Both planes together take as many rows of what comes back. */
export const chromaRowsOf = (height: number): number => Math.ceil(height / 2);

/** An expression for a shader, kept inside the picture where that has an odd size: the last column or row counts twice. */
export const clampTo = (size: number, expression: string): string => (size % 2 ? `min(${expression}, ${size - 1})` : expression);

/** Copies a frame without the padding of its rows. */
export const copyRows = (from: Uint8Array, to: Uint8Array, width: number, height: number): void => {
  const stride = strideOf(width);
  if (stride === width) return to.set(from);
  let [source, target] = [0, 0];
  for (let row = 0; row < height + 2 * chromaRowsOf(height); ++row) {
    // Luma, and then two planes of chroma with half as many rows of half the length.
    const half = row < height ? 1 : 2;
    const length = Math.ceil(width / half);
    to.set(from.subarray(source, source + length), target);
    source += stride / half;
    target += length;
  }
};

export interface Picture {
  width: number;
  height: number;
  colorSpace: ColorSpace;
  /** Whether the lowest row comes first. */
  isUpsideDown?: boolean;
  /** Whether transparent parts still have to be blended with black. */
  isTransparent?: boolean;
  /** Whether the texture has to be RGB and not RGBA. */
  isRgb?: boolean;
}

/** One triangle that covers everything. */
const VERTEX_SHADER = `#version 300 es
void main() { gl_Position = vec4(gl_VertexID == 1 ? 3 : -1, gl_VertexID == 2 ? 3 : -1, 0, 1); }`;

/**
 * Each pixel of the output holds four bytes of the frame, laid out as `strideOf` says. Below the
 * luma, one row holds two rows of chroma.
 */
const createFragmentShader = ({ width, height, colorSpace: matrix, isUpsideDown, isTransparent }: Picture) => `#version 300 es
precision highp float;
precision highp int;
uniform highp sampler2D image;
out uvec4 result;

ivec3 rgb(int x, int y) {
  ivec4 color = ivec4(texelFetch(image, ivec2(${clampTo(width, "x")}, ${isUpsideDown ? `${height - 1} - ` : ""}${clampTo(height, "y")}), 0) * 255. + .5);
  return ${isTransparent ? "(color.rgb * color.a + 127) / 255" : "color.rgb"};
}
int weigh(ivec3 color, ivec3 row) { return color.r * row.r + color.g * row.g + color.b * row.b; }
int luma(int x, int y) { return (weigh(rgb(x, y), ivec3(${MATRICES[matrix][0]})) + ${LUMA_BIAS}) >> 15; }
int chroma(int x, int y, ivec3 row) {
  return (weigh(rgb(x, y) + rgb(x + 1, y) + rgb(x, y + 1) + rgb(x + 1, y + 1), row) + ${CHROMA_BIAS}) >> 17;
}

void main() {
  int x = int(gl_FragCoord.x), y = int(gl_FragCoord.y);
  if (y < ${height}) {
    x *= 4;
    result = uvec4(luma(x, y), luma(x + 1, y), luma(x + 2, y), luma(x + 3, y));
    return;
  }
  y = (y - ${height}) * 2;
  if (x >= ${strideOf(width) / 8}) {
    x -= ${strideOf(width) / 8};
    ++y;
  }
  bool isV = y >= ${chromaRowsOf(height)};
  ivec3 row = isV ? ivec3(${MATRICES[matrix][2]}) : ivec3(${MATRICES[matrix][1]});
  x *= 8;
  y = (isV ? y - ${chromaRowsOf(height)} : y) * 2;
  result = uvec4(chroma(x, y, row), chroma(x + 2, y, row), chroma(x + 4, y, row), chroma(x + 6, y, row));
}`;

/** A picture on its way. */
export interface Conversion {
  /** Whether `read` would not have to wait. Throws if the context was lost. */
  isReady(): boolean;
  /** Writes the frame, and makes room for another. Changes the pack buffer. */
  read(output: ArrayBuffer): void;
}

export interface GlConverter {
  /**
   * Converts what `load` puts into the texture of the active unit, which has to be unit 0, or
   * returns undefined if there is no room. Changes that texture, the framebuffers, the viewport,
   * the program, the vertex array and the pack buffer.
   */
  start(load: () => void): Conversion | undefined;
  /** False once the context was lost, also if it is back. */
  isAlive(): boolean;
  /** Conversions on their way fail. */
  destroy(): void;
}

/** Undefined if the context cannot do it. Changes the same state as `start`. */
export const createGlConverter = (gl: WebGL2RenderingContext, picture: Picture, slots: number): GlConverter | undefined => {
  const { width, height } = picture;
  const [columns, rows] = [strideOf(width) / 4, height + chromaRowsOf(height)];
  if (Math.max(width, rows) > gl.getParameter(gl.MAX_TEXTURE_SIZE)) return;
  const program = gl.createProgram();
  const vertices = gl.createVertexArray();
  const framebuffer = gl.createFramebuffer();
  const [image, output] = [gl.createTexture(), gl.createTexture()];
  const buffers = Array.from({ length: slots }, () => gl.createBuffer());
  const free = [...buffers];
  let isDestroyed = false;

  const destroy = () => {
    isDestroyed = true;
    gl.deleteProgram(program);
    gl.deleteVertexArray(vertices);
    gl.deleteFramebuffer(framebuffer);
    [image, output].forEach(texture => gl.deleteTexture(texture));
    buffers.forEach(buffer => gl.deleteBuffer(buffer));
  };

  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX_SHADER], [gl.FRAGMENT_SHADER, createFragmentShader(picture)]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
    gl.deleteShader(shader); // As soon as the program is.
  }
  gl.linkProgram(program);
  gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
  // The output is made of integers, which are never blended or dithered.
  for (const [texture, format, ...size] of [[output, gl.RGBA8UI, columns, rows], [image, picture.isRgb ? gl.RGB8 : gl.RGBA8, width, height]] as const) {
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, ...size);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  }
  const isComplete = (texture: WebGLTexture) => {
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
    return gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  };
  const isAllocated = (buffer: WebGLBuffer) => {
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
    gl.bufferData(gl.PIXEL_PACK_BUFFER, columns * rows * 4, gl.STREAM_READ);
    return gl.getBufferParameter(gl.PIXEL_PACK_BUFFER, gl.BUFFER_SIZE) === columns * rows * 4;
  };
  const isUsable =
    isComplete(image) &&
    isComplete(output) &&
    // Every browser that was tested has this, but it could also be numbers of 32 bits.
    gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_FORMAT) === gl.RGBA_INTEGER &&
    gl.getParameter(gl.IMPLEMENTATION_COLOR_READ_TYPE) === gl.UNSIGNED_BYTE &&
    buffers.every(isAllocated) &&
    gl.getProgramParameter(program, gl.LINK_STATUS);
  if (!isUsable) {
    destroy();
    return;
  }

  const isAlive = () => !isDestroyed && !gl.isContextLost() && gl.isProgram(program);

  return {
    isAlive,
    destroy,
    start(load) {
      const buffer = free.pop();
      if (!buffer) return;
      gl.bindTexture(gl.TEXTURE_2D, image);
      load();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.viewport(0, 0, columns, rows);
      gl.useProgram(program);
      gl.bindVertexArray(vertices);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
      gl.readPixels(0, 0, columns, rows, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, 0);
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)!;
      gl.flush();
      return {
        isReady() {
          const status = isDestroyed || gl.isContextLost() ? gl.WAIT_FAILED : gl.clientWaitSync(fence, 0, 0);
          if (status === gl.WAIT_FAILED) {
            gl.deleteSync(fence);
            throw new Error("The WebGL context of the canvas was lost before the frame could be read");
          }
          return status !== gl.TIMEOUT_EXPIRED;
        },
        read(output) {
          gl.deleteSync(fence);
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
          const target = new Uint8Array(output);
          const padded = target.length === columns * rows * 4 ? target : new Uint8Array(columns * rows * 4);
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, padded);
          if (padded !== target) copyRows(padded, target, width, height);
          free.push(buffer);
        },
      };
    },
  };
};

let channel: MessageChannel | undefined;
const waiting: (() => void)[] = [];
/** Lets everything else run that is due. A timer would sleep for longer than this takes. */
const nextTask = (): Promise<void> => {
  if (!channel) {
    channel = new MessageChannel();
    channel.port1.onmessage = () => waiting.shift()!();
  }
  return new Promise(resolve => {
    waiting.push(resolve);
    channel!.port2.postMessage(0);
  });
};

export const untilReady = async (conversion: Conversion): Promise<void> => {
  while (!conversion.isReady()) {
    // Asking is not free, and Firefox warns of too many questions.
    const asked = performance.now();
    while (performance.now() - asked < 0.5) await nextTask();
  }
};
