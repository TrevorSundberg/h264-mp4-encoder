// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Runs in a worker of its own, which converts canvases to I420 on the GPU for all encoders of a page,
// so that 1.5 instead of 4 bytes per pixel come back and no encoding worker waits for them. WebGL2
// is ready at once. WebGPU takes about half as long per frame, but its first device holds up the GPU
// for some 200 ms, so it only takes over once a video has kept WebGL2 busy for a while.
import { MATRICES } from "./color.js";
import type { ConvertRequest, ConvertResponse } from "./protocol.js";
import { CHROMA_BIAS, chromaRowsOf, clampTo, copyRows, createGlConverter, LUMA_BIAS, strideOf, untilReady, type Picture } from "./webgl.js";

/** Frames that a converter works on at the same time. More of them take memory without being faster. */
const SLOTS = 3;
/** Fewer for enormous frames. */
const MAX_SLOT_BYTES = 64 * 1024 * 1024;
/** Pixels of the frames that follow while others are converted, before a device is opened: 60 frames at 1080p. */
const PATIENCE = 60 * 1920 * 1080;

type Post = (message: ConvertResponse, transfer?: Transferable[]) => void;

interface Converter {
  /** Writes the frame as I420, or returns undefined if there is no room. The frame may be closed at once. */
  start(frame: VideoFrame, output: ArrayBuffer): Promise<void> | undefined;
  destroy(): void;
}

let context: WebGL2RenderingContext | null | undefined;

const createWebGl = (picture: Picture, slots: number): Converter | undefined => {
  if (!context || context.isContextLost()) {
    // It fails without a real GPU, where nothing is gained.
    context = new OffscreenCanvas(1, 1).getContext("webgl2", { alpha: false, antialias: false, depth: false, failIfMajorPerformanceCaveat: true });
    context?.pixelStorei(context.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  }
  if (!context) return;
  const gl = context;
  const converter = createGlConverter(gl, picture, slots);
  return converter && {
    destroy: converter.destroy,
    start(frame, output) {
      const conversion = converter.start(() => gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, frame));
      return conversion && untilReady(conversion).then(() => conversion.read(output));
    },
  };
};

/** The buffer holds four bytes per number. */
const createShader = ({ width, height, colorSpace }: Picture, stride: number) => `
@group(0) @binding(0) var image: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> yuv: array<u32>;

fn rgb(x: u32, y: u32) -> vec3i { return vec3i(textureLoad(image, vec2u(${clampTo(width, "x")}, y), 0).rgb * 255 + 0.5); }
fn luma(color: vec3i) -> u32 { return u32((dot(color, vec3i(${MATRICES[colorSpace][0]})) + ${LUMA_BIAS}) >> 15); }
fn chroma(sum: vec3i, row: vec3i) -> u32 { return u32((dot(sum, row) + ${CHROMA_BIAS}) >> 17); }

@compute @workgroup_size(8, 8) fn convert(@builtin(global_invocation_id) id: vec3u) {
  let x = id.x * 8;
  let y = id.y * 2;
  if (x >= ${width} || y >= ${height}) { return; }
  let next = ${clampTo(height, "y + 1")};
  var top: vec2u;
  var bottom: vec2u;
  var u: u32;
  var v: u32;
  for (var i = 0u; i < 4; i++) {
    let a = rgb(x + i * 2, y);
    let b = rgb(x + i * 2 + 1, y);
    let c = rgb(x + i * 2, next);
    let d = rgb(x + i * 2 + 1, next);
    let shift = i % 2 * 16;
    top[i / 2] |= (luma(a) | (luma(b) << 8)) << shift;
    bottom[i / 2] |= (luma(c) | (luma(d) << 8)) << shift;
    u |= chroma(a + b + c + d, vec3i(${MATRICES[colorSpace][1]})) << (i * 8);
    v |= chroma(a + b + c + d, vec3i(${MATRICES[colorSpace][2]})) << (i * 8);
  }
  let at = (y * ${stride} + x) / 4;
  yuv[at] = top.x;
  yuv[at + 1] = top.y;
  let below = (next * ${stride} + x) / 4;
  yuv[below] = bottom.x;
  yuv[below + 1] = bottom.y;
  let chroma_at = ${(stride * height) / 4} + id.y * ${stride / 8} + id.x;
  yuv[chroma_at] = u;
  yuv[chroma_at + ${(stride / 8) * chromaRowsOf(height)}] = v;
}`;

let device: Promise<GPUDevice | undefined> | undefined;
const openDevice = async (): Promise<GPUDevice | undefined> => {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter || adapter.info.isFallbackAdapter) return;
  const opened = await adapter.requestDevice();
  opened.lost.then(() => (device = undefined));
  return opened;
};

const createWebGpu = async (picture: Picture, slots: number): Promise<Converter | undefined> => {
  const gpu = await (device ??= openDevice());
  if (!gpu) return;
  const { width, height } = picture;
  const stride = strideOf(width);
  const size = stride * (height + chromaRowsOf(height));
  const module = gpu.createShaderModule({ code: createShader(picture, stride) });
  const pipeline = await gpu.createComputePipelineAsync({ layout: "auto", compute: { module } });

  // One of each is enough, as the GPU works through the frames in order.
  const texture = gpu.createTexture({
    size: [width, height],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  const yuv = gpu.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const bindings = gpu.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: { buffer: yuv } }],
  });
  const buffers = Array.from({ length: slots }, () => gpu.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }));
  const free = [...buffers];

  const convert = async (frame: VideoFrame, output: ArrayBuffer, buffer: GPUBuffer): Promise<void> => {
    // Without this, a command that is refused would leave the previous frame in the buffer.
    gpu.pushErrorScope("validation");
    gpu.queue.copyExternalImageToTexture({ source: frame }, { texture, premultipliedAlpha: true }, [width, height]);
    const commands = gpu.createCommandEncoder();
    const pass = commands.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, bindings);
    pass.dispatchWorkgroups(Math.ceil(stride / 64), Math.ceil(height / 16));
    pass.end();
    commands.copyBufferToBuffer(yuv, 0, buffer, 0, size);
    gpu.queue.submit([commands.finish()]);
    const [refused] = await Promise.all([gpu.popErrorScope(), buffer.mapAsync(GPUMapMode.READ)]);
    if (refused) throw refused;

    copyRows(new Uint8Array(buffer.getMappedRange()), new Uint8Array(output), width, height);
    buffer.unmap();
    free.push(buffer);
  };

  return {
    start(frame, output) {
      const buffer = free.pop();
      return buffer && convert(frame, output, buffer);
    },
    destroy: () => [texture, yuv, ...buffers].forEach(resource => resource.destroy()), // Rejects every mapAsync.
  };
};

/** Converts the frames of one encoder, in order. */
const openQueue = async (id: number, picture: Picture, post: Post) => {
  const pixels = picture.width * picture.height;
  const slots = Math.max(1, Math.min(SLOTS, Math.floor(MAX_SLOT_BYTES / (pixels * 1.5))));
  const tryWebGpu = () => createWebGpu(picture, slots).catch(() => undefined);
  let isPatient = !device;
  let converter = (device && (await tryWebGpu())) || createWebGl(picture, slots);
  const queue: { frame: VideoFrame; output: ArrayBuffer }[] = [];
  let last = Promise.resolve();
  /** Frames that were added and not returned yet. */
  let pending = 0;
  let followed = 0;
  let isClosed = false;

  const startNext = () => {
    while (queue.length && !isClosed) {
      const { frame, output } = queue[0];
      let done: Promise<void> | undefined;
      try {
        done = converter!.start(frame, output);
      } catch (error) {
        done = Promise.reject(error);
      }
      if (!done) return;
      queue.shift();
      frame.close();
      done.catch(() => {}); // Handled below, but maybe not at once.
      last = last.then(() => done).then(
        () => post({ type: "converted", id, data: output }, [output]),
        () => post({ type: "converted", id }), // The page still has the frame.
      ).then(() => {
        --pending;
        startNext();
      });
    }
  };

  const upgrade = async () => {
    const better = await tryWebGpu();
    if (!better || isClosed) return better?.destroy();
    const before = converter!;
    converter = better;
    const finished = last;
    startNext();
    await finished;
    before.destroy();
  };

  return {
    isUsable: !!converter,
    add(frame: VideoFrame, output: ArrayBuffer) {
      queue.push({ frame, output });
      startNext();
      // A page that records at the pace of the screen would gain nothing from being faster.
      if (++pending > 1 && isPatient && (followed += pixels) > PATIENCE) {
        isPatient = false;
        upgrade();
      }
    },
    close() {
      isClosed = true;
      queue.splice(0).forEach(({ frame }) => frame.close());
      converter?.destroy();
    },
  };
};

/** Handles the requests of all encoders. */
export const createConverters = (post: Post) => {
  const queues = new Map<number, ReturnType<typeof openQueue>>();
  return (request: ConvertRequest): void => {
    const { id } = request;
    if (request.type === "open") {
      const opening = openQueue(id, request, post);
      queues.set(id, opening);
      opening.then(({ isUsable }) => post({ type: "opened", id, isUsable }), () => post({ type: "opened", id, isUsable: false }));
      return;
    }
    queues.get(id)?.then(queue => (request.type === "convert" ? queue.add(request.frame, request.output) : queue.close()), () => {});
    if (request.type === "close") queues.delete(id);
  };
};
