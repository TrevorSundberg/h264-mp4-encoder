// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// An H.264 encoder that runs on the GPU, so that the pixels of a canvas never leave it: only the
// compressed bits are read back. shaders.ts has the shaders.
import type { CanvasLike, ColorSpace, PixelFormat } from "../types.js";
import { getPrograms, type SharedDevice } from "./device.js";
import { KEY_OFFSET } from "./rate.js";
import { sizesOf } from "./shaders.js";
import { createTables } from "./tables.js";

export interface ShaderSettings {
  /** Distance between key frames. 0 makes only the first frame a key frame. */
  groupOfPictures: number;
  colorSpace: ColorSpace;
  /** Only used to choose the H.264 level. */
  frameRate: number;
}

/** Something the browser can draw, or raw pixels. */
export type Picture = CanvasLike | ImageBitmap | VideoFrame | { bytes: Uint8Array; format: PixelFormat };

export interface EncodedFrame {
  /** An access unit, with a length of 4 bytes before the slice. */
  data: Uint8Array<ArrayBuffer>;
  isKey: boolean;
}

export interface ShaderEncoder {
  parameterSets: { sps: Uint8Array<ArrayBuffer>; pps: Uint8Array<ArrayBuffer> };
  /**
   * Captures the picture before this returns, and resolves with the compressed frame. Call it again
   * without waiting to keep the GPU busy, but not without limit: every waiting frame takes memory.
   * If the picture cannot be captured, this throws and nothing has happened.
   */
  encode(picture: Picture, chooseQuantizer: (isKey: boolean) => number): Promise<EncodedFrame>;
  /** What a decoder shows for the last frame, as I420 with whole macroblocks. For tests. */
  reconstruction(): Promise<Uint8Array>;
  /** Frees the memory. The device stays, for other encoders. */
  destroy(): void;
}

/** Forward and backward scaling by position class: even, odd, mixed. Clause 8.5.9, and its inverse. */
const SCALE = [[13107, 5243, 8066], [11916, 4660, 7490], [10082, 4194, 6554], [9362, 3647, 5825], [8192, 3355, 5243], [7282, 2893, 4559]];
const UNSCALE = [[10, 16, 13], [11, 18, 14], [13, 20, 16], [14, 23, 18], [16, 25, 20], [18, 29, 23]];
/** Table 8-15, from a quantizer of 30 on. */
const CHROMA_QP = [29, 30, 31, 32, 32, 33, 34, 34, 35, 35, 36, 36, 37, 37, 37, 38, 38, 38, 39, 39, 39, 39];
/** Table 8-16, from 16 on. */
const ALPHA = [4, 4, 5, 6, 7, 8, 9, 10, 12, 13, 15, 17, 20, 22, 25, 28, 32, 36, 40, 45, 50, 56, 63, 71, 80, 90, 101, 113, 127, 144, 162, 182, 203, 226, 255, 255];
const BETA = [2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15, 16, 16, 17, 17, 18, 18];
/** Table 8-17, from 17 on. */
const CLIP = [
  [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 6, 6, 7, 8, 9, 10, 11, 13],
  [0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 5, 5, 6, 7, 8, 8, 10, 11, 12, 13, 15, 17],
  [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 6, 6, 7, 8, 9, 10, 11, 13, 14, 16, 18, 20, 23, 25],
];
/** Table A-1: level, macroblocks per second, macroblocks per frame. */
const LEVELS = [
  [10, 1485, 99], [11, 3000, 396], [12, 6000, 396], [13, 11880, 396], [21, 19800, 792], [22, 20250, 1620], [30, 40500, 1620],
  [31, 108000, 3600], [32, 216000, 5120], [40, 245760, 8192], [42, 522240, 8704], [50, 589824, 22080], [51, 983040, 36864],
  [52, 2073600, 36864], [60, 4177920, 139264], [61, 8355840, 139264], [62, 16711680, 139264],
];
const FRAME_NUMBER_BITS = 8;

/** Writes headers bit by bit. */
const createWriter = () => {
  const bits: number[] = [];
  const put = (size: number, value: number): void => {
    for (let i = size - 1; i >= 0; --i) bits.push(Math.floor(value / 2 ** i) & 1);
  };
  const ue = (value: number): void => {
    const size = Math.floor(Math.log2(value + 1));
    put(size, 0);
    put(size + 1, value + 1);
  };
  return {
    bits,
    put,
    ue,
    se: (value: number): void => ue(value > 0 ? value * 2 - 1 : -value * 2),
    /** Fills the last byte up with zeros. */
    bytes(): Uint8Array<ArrayBuffer> {
      const result = new Uint8Array(Math.ceil(bits.length / 8));
      bits.forEach((bit, i) => (result[i >> 3] |= bit << (7 - (i & 7))));
      return result;
    },
  };
};

/** Clause 7.4.1: a 3 after any two zeros that a byte of 3 or less follows. Leaves 4 bytes for the length. */
const toNal = (raw: Uint8Array): Uint8Array<ArrayBuffer> => {
  const stuffed: number[] = [];
  for (let at = raw.indexOf(0); at >= 0 && at + 2 < raw.length; at = raw.indexOf(0, at + 1)) {
    if (raw[at + 1] === 0 && raw[at + 2] <= 3) {
      stuffed.push(at + 2);
      ++at; // The search goes on at the byte after the 3, which starts a new count.
    }
  }
  const nal = new Uint8Array(4 + raw.length + stuffed.length);
  let from = 0;
  let to = 4;
  for (const at of stuffed) {
    nal.set(raw.subarray(from, at), to);
    to += at - from;
    nal[to++] = 3;
    from = at;
  }
  nal.set(raw.subarray(from), to);
  new DataView(nal.buffer).setUint32(0, nal.length - 4);
  return nal;
};

const createParameterSets = (width: number, height: number, { colorSpace, frameRate }: ShaderSettings) => {
  const { columns, rows } = sizesOf(width, height);
  const count = columns * rows;
  const level = LEVELS.find(([, perSecond, perFrame]) => count <= perFrame && count * frameRate <= perSecond) ?? LEVELS[LEVELS.length - 1];
  const sps = createWriter();
  sps.put(8, 0x67);
  sps.put(8, 66); // Baseline profile, and with the next bits its constrained variant
  sps.put(8, 0xc0);
  sps.put(8, level[0]);
  sps.ue(0);
  sps.ue(FRAME_NUMBER_BITS - 4);
  sps.ue(2); // Frames are shown in the order of decoding
  sps.ue(1); // Reference frames
  sps.put(1, 0);
  sps.ue(columns - 1);
  sps.ue(rows - 1);
  sps.put(2, 3); // Frame macroblocks only, direct_8x8_inference
  // What to cut off, in pairs of pixels. The pixel that makes an odd size even stays.
  const right = Math.floor((columns * 16 - width) / 2);
  const bottom = Math.floor((rows * 16 - height) / 2);
  sps.put(1, right || bottom ? 1 : 0);
  if (right || bottom) [0, right, 0, bottom].forEach(sps.ue);
  sps.put(1, 1); // VUI
  sps.put(2, 0);
  sps.put(5, 0b11010); // Video signal type: of unspecified format, limited range
  sps.put(1, 1);
  sps.put(8, 1); // Primaries of BT.709, which sRGB shares
  sps.put(8, 13); // Transfer function of sRGB
  sps.put(8, colorSpace === "bt601" ? 6 : 1);
  sps.put(5, 0); // No chroma location, timing, NAL and VCL HRD, picture structure
  sps.put(2, 3); // Bitstream restriction, motion vectors over picture boundaries
  [0, 0, 15, 15, 0, 1].forEach(sps.ue); // The last two: nothing is reordered, and one frame is kept
  sps.put(1, 1);
  const pps = createWriter();
  pps.put(8, 0x68);
  pps.ue(0);
  pps.ue(0);
  pps.put(2, 0); // CAVLC
  [0, 0, 0].forEach(pps.ue); // Slice groups, reference frames
  pps.put(3, 0); // No weighted prediction
  [0, 0, 0].forEach(pps.se); // Quantizers are 26 plus what the slice says
  pps.put(3, 0b100); // Deblocking control, no constrained intra prediction, no redundant pictures
  pps.put(1, 1);
  return { sps: toNal(sps.bytes()).slice(4), pps: toNal(pps.bytes()).slice(4) };
};

/** What the shaders need to know about the quantizer. */
const describeQuantizer = (qp: number): { chromaQp: number; vectors: number[][] } => {
  const chromaQp = qp < 30 ? qp : CHROMA_QP[qp - 30];
  const unscale = (value: number) => UNSCALE[value % 6].map(factor => factor << Math.floor(value / 6));
  const edge = (value: number) => [ALPHA[value - 16] ?? 0, BETA[value - 16] ?? 0, 0, 0];
  const clip = (value: number) => [0, ...CLIP.map(row => row[value - 17] ?? 0)];
  return {
    chromaQp,
    vectors: [
      [...SCALE[qp % 6], 0], [...SCALE[chromaQp % 6], 0], [...unscale(qp), 0], [...unscale(chromaQp), 0],
      edge(qp), edge(chromaQp), clip(qp), clip(chromaQp),
    ],
  };
};

/** Arguments of indirect dispatches: no groups yet, in one row and layer. */
const nothing = (dispatches: number) => new Uint32Array(dispatches * 4).map((_, i) => +(i % 4 === 1 || i % 4 === 2));
/** How many there are in the buffers for them. */
const LISTS = { todo: nothing(5), moving: nothing(2) };

/** A pass, and its dispatches with their place in the buffer of numbers. */
interface Step {
  name: string;
  /** `list` is where the number of groups is, if the GPU decides. */
  waves: { offset?: number; groups: number[]; list?: { buffer: keyof typeof LISTS; offset: number } }[];
}

/** The buffers of a frame that is on its way back from the GPU. */
interface Slot {
  bits: GPUBuffer;
  staging: GPUBuffer;
  /** Bytes that the last frame has written, which the next one must clear. */
  used: number;
  groups: Map<string, GPUBindGroup>;
}

/** Rejects if the video is too large for the graphics card. */
export const createShaderEncoder = async (shared: SharedDevice, width: number, height: number, settings: ShaderSettings): Promise<ShaderEncoder> => {
  const { device } = shared;
  const { columns, rows, buffers: sizes, headerBits } = sizesOf(width, height);
  const { maxStorageBufferBindingSize, maxBufferSize, maxTextureDimension2D } = device.limits;
  if (Math.max(...Object.values(sizes)) > Math.min(maxStorageBufferBindingSize, maxBufferSize) || Math.max(width, height) > maxTextureDimension2D) {
    throw new RangeError(`${width}x${height} is too large for this graphics card`);
  }
  const { passes, programs } = await getPrograms(shared, width, height, settings.colorSpace);

  /** Everything to free at the end. */
  const owned = new Set<GPUBuffer | GPUTexture>();
  /** Starts to collect errors, which the GPU reports later and without an exception. The returned function ends that, and rejects if there was one. */
  const watch = (): (() => Promise<void>) => {
    device.pushErrorScope("validation");
    device.pushErrorScope("out-of-memory");
    return async () => {
      const [outOfMemory, refused] = await Promise.all([device.popErrorScope(), device.popErrorScope()]);
      if (outOfMemory) throw new Error("The graphics card is out of memory");
      if (refused) throw new Error(`The graphics card refused a command: ${refused.message}`);
    };
  };

  const { STORAGE, INDIRECT, COPY_SRC, COPY_DST, UNIFORM, MAP_READ } = GPUBufferUsage;
  const createBuffer = (label: string, size: number, usage: number): GPUBuffer => {
    const buffer = device.createBuffer({ label, size: Math.ceil(size / 4) * 4, usage });
    owned.add(buffer);
    return buffer;
  };
  const destroy = (): void => {
    owned.forEach(resource => resource.destroy());
    owned.clear();
  };
  const verify = watch();
  const named = new Map<string, GPUBuffer>();
  for (const [name, size] of Object.entries(sizes)) if (name !== "bits") named.set(name, createBuffer(name, size, STORAGE | COPY_SRC | COPY_DST | (name in LISTS ? INDIRECT : 0)));
  const tables = createTables();
  named.set("tables", createBuffer("tables", tables.byteLength, STORAGE | COPY_DST));
  device.queue.writeBuffer(named.get("tables")!, 0, tables);
  const uniform = createBuffer("frame", 160, UNIFORM | COPY_DST);
  named.set("frame", uniform);

  // Some passes run several times, with a number from this buffer: key frames for all macroblocks
  // with the same x + 2y, which also need their first row, `spread` for its rounds, and `settle` for its colors.
  const waveCount = columns + rows * 2 + 15;
  const waveData = new Uint32Array(waveCount * 64);
  const waves = Array.from({ length: columns + (rows - 1) * 2 }, (_, wave) => {
    const first = Math.max(0, Math.ceil((wave - columns + 1) / 2));
    waveData[wave * 64 + 1] = first;
    return { offset: wave * 256, groups: [Math.min(rows - 1, wave >> 1) - first + 1] };
  }).filter(({ groups: [count] }) => count > 0); // In a single column, every second one is empty.
  for (let wave = 0; wave < waveCount; ++wave) waveData[wave * 64] = wave;
  const step = (name: string): Step => ({ name, waves: [{ groups: passes[name].groups }] });
  const numbered = (name: string, numbers: number[]): Step => ({
    name,
    waves: numbers.map(number => ({ offset: number * 256, groups: passes[name].groups })),
  });
  const marked = [0, 1, 2, 3, 4].map(number => ({ offset: number * 256, groups: [], list: { buffer: "todo" as const, offset: number * 16 } }));
  /** A pass that only runs where something has changed */
  const ifMoving = ({ name, waves }: Step, offset = 0): Step => ({ name, waves: passes.still ? waves.map(wave => ({ ...wave, list: { buffer: "moving", offset } })) : waves });
  const last = ["deblock", "pad", "runs", "measure", "starts", "write"].map(step);
  const steps: Record<"key" | "inter", Step[]> = {
    key: [step("shrink"), { name: "intra", waves }, ...last],
    inter: [
      step("shrink"), ...(passes.still ? [step("still")] : []), ifMoving(step("coarse"), 16), ifMoving(numbered("spread", [0, 1, 2])), ifMoving(step("search")),
      numbered("settle", [0, 1, 2, 3, 4, 0, 1, 2, 3, 4]), ifMoving(step("refine")), numbered("settle", [5, 6, 7, 8, 9]), ifMoving(step("pick")),
      numbered("settle", [10, 11, 12, 13, 14]), ...["luma", "chroma", "decide", "finish"].map(step), { name: "intra", waves: marked }, ...last,
    ],
  };
  const waveBuffer = createBuffer("wave", waveData.byteLength, UNIFORM | COPY_DST);
  device.queue.writeBuffer(waveBuffer, 0, waveData);

  const texture = device.createTexture({
    size: [width, height],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  owned.add(texture);
  const view = texture.createView();

  const createGroup = (name: string, bits?: GPUBuffer): GPUBindGroup => {
    const { layout, names } = programs.get(name)!;
    const entries = names.map((buffer, binding): GPUBindGroupEntry => {
      if (buffer === "texture") return { binding, resource: view };
      if (buffer === "wave") return { binding, resource: { buffer: waveBuffer, size: 16 } };
      return { binding, resource: { buffer: buffer === "bits" ? bits! : named.get(buffer)! } };
    });
    return device.createBindGroup({ layout, entries });
  };
  const usesBits = (name: string) => programs.get(name)!.names.includes("bits");
  const groups = new Map(Object.keys(passes).filter(name => !usesBits(name)).map(name => [name, createGroup(name)]));
  await verify().catch(error => {
    destroy();
    throw error;
  });

  const free: Slot[] = [];
  const createSlot = (): Slot => {
    const bits = createBuffer("bits", sizes.bits, STORAGE | COPY_SRC | COPY_DST);
    return {
      bits,
      staging: createBuffer("staging", sizes.bits, MAP_READ | COPY_DST),
      used: 0,
      groups: new Map(Object.keys(passes).filter(usesBits).map(name => [name, createGroup(name, bits)])),
    };
  };

  const parameterSets = createParameterSets(width, height, settings);
  let frameInGroup = 0;
  let keyFrames = 0;
  let frames = 0;
  /** Bytes to read back at once. If a frame is larger, the rest needs another round trip. */
  let guess = Math.min(sizes.bits, 65536 + columns * rows * 32);

  /** Whole macroblocks of a plane, for pictures of other sizes. */
  let scratch: Uint8Array<ArrayBuffer> | undefined;
  /** Writes I420 or NV12, with the last pixels repeated up to whole macroblocks. */
  const upload = (pixels: Uint8Array, isInterleaved: boolean): void => {
    const write = (to: number, data: Uint8Array, from: number, size: number) =>
      device.queue.writeBuffer(named.get("picture")!, to, data as Uint8Array<ArrayBuffer>, from, size);
    let from = 0;
    let to = 0;
    for (const plane of [0, 1, 2]) {
      const half = plane ? 2 : 1;
      const [w, h, stride, lines] = [Math.ceil(width / half), Math.ceil(height / half), (columns * 16) / half, (rows * 16) / half];
      const isPacked = plane > 0 && isInterleaved;
      if (stride === w && !isPacked) {
        write(to, pixels, from, w * h);
        if (lines > h) {
          const rest = new Uint8Array(w * (lines - h));
          for (let at = 0; at < rest.length; at += w) rest.set(pixels.subarray(from + w * (h - 1), from + w * h), at);
          write(to + w * h, rest, 0, rest.length);
        }
      } else {
        scratch ??= new Uint8Array(columns * rows * 256);
        for (let y = 0; y < lines; ++y) {
          const at = y * stride;
          const row = Math.min(y, h - 1);
          if (isPacked) {
            const start = width * height + row * w * 2 + plane - 1;
            for (let x = 0; x < w; ++x) scratch[at + x] = pixels[start + x * 2];
          } else {
            scratch.set(pixels.subarray(from + row * w, from + row * w + w), at);
          }
          scratch.fill(scratch[at + w - 1], at + w, at + stride);
        }
        write(to, scratch, 0, stride * lines);
      }
      from += w * h;
      to += stride * lines;
    }
  };

  /** Pixels of 3 bytes, which textures do not have, in 4. */
  let widened: Uint32Array<ArrayBuffer> | undefined;
  const widen = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
    widened ??= new Uint32Array(width * height);
    for (let i = 0, at = 0; i < widened.length; ++i, at += 3) widened[i] = bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16);
    return new Uint8Array(widened.buffer);
  };

  /** Returns the pass that makes YUV of it, if one is needed. */
  const capture = (picture: Picture): "convert" | "swapped" | undefined => {
    if (!("bytes" in picture)) {
      // Transparent parts become darker, as if there was black behind them.
      device.queue.copyExternalImageToTexture({ source: picture }, { texture, premultipliedAlpha: true }, [width, height]);
      return "convert";
    }
    const { bytes, format } = picture;
    if (format === "i420" || format === "nv12") return void upload(bytes, format === "nv12");
    const pixels = format === "rgb" || format === "bgr" ? widen(bytes) : (bytes as Uint8Array<ArrayBuffer>);
    device.queue.writeTexture({ texture }, pixels, { bytesPerRow: width * 4 }, [width, height]);
    return format === "bgra" || format === "bgr" ? "swapped" : "convert";
  };

  const createHeader = (isKey: boolean, qp: number) => {
    const header = createWriter();
    header.put(8, isKey ? 0x65 : 0x61);
    header.ue(0);
    header.ue(isKey ? 7 : 5); // All slices of the picture are I, or P
    header.ue(0);
    header.put(FRAME_NUMBER_BITS, frameInGroup % 2 ** FRAME_NUMBER_BITS);
    if (isKey) {
      header.ue(keyFrames % 2);
      header.put(2, 0);
    } else {
      header.put(3, 0); // One reference frame, in its usual place, and sliding window marking
    }
    header.se(qp - 26);
    header.ue(0); // Deblocking, with
    header.put(2, 3); // no offsets to its thresholds
    return header;
  };

  const read = async (slot: Slot, header: ReturnType<typeof createWriter>, asked: number): Promise<Uint8Array<ArrayBuffer>> => {
    let size = asked;
    for (;;) {
      await slot.staging.mapAsync(GPUMapMode.READ, 0, size);
      const range = slot.staging.getMappedRange(0, size);
      const [length, run] = new Uint32Array(range, 0, 2);
      const used = headerBits / 8 + Math.ceil((length + 8) / 8);
      if (used > sizes.bits) throw new Error("The frame is too large");
      slot.used = Math.ceil(used / 4) * 4;
      if (used > size) {
        slot.staging.unmap();
        size = Math.ceil(used / 8) * 8;
        const commands = device.createCommandEncoder();
        commands.copyBufferToBuffer(slot.bits, 0, slot.staging, 0, size);
        device.queue.submit([commands.finish()]);
        continue;
      }
      guess = Math.min(sizes.bits, Math.ceil(Math.max(guess * 0.95, used * 1.5 + 4096) / 8) * 8);
      // The macroblocks go on in the middle of the header's last byte.
      const start = header.bits.length;
      const tail = createWriter();
      if (run) tail.ue(run);
      tail.put(1, 1);
      const bits = start + length;
      const raw = new Uint8Array(Math.ceil((bits + tail.bits.length) / 8));
      const head = header.bytes();
      raw.set(head);
      const first = start >> 3;
      const coded = new Uint8Array(range, headerBits / 8, Math.ceil(((start & 7) + length) / 8));
      raw.set(coded, first);
      if (first < head.length) raw[first] |= head[first];
      tail.bits.forEach((bit, i) => (raw[(bits + i) >> 3] |= bit << (7 - ((bits + i) & 7))));
      slot.staging.unmap();
      return toNal(raw);
    }
  };

  /** The reason if the device was lost, which may become known a moment after the first failure. */
  const explain = (error: unknown): Promise<unknown> =>
    new Promise(resolve => {
      if (shared.lost) return resolve(shared.lost);
      const listener = (reason: unknown) => {
        shared.listeners.delete(listener);
        clearTimeout(timer);
        resolve(reason);
      };
      const timer = setTimeout(listener, 1000, error);
      shared.listeners.add(listener);
    });

  return {
    parameterSets,

    encode(picture, chooseQuantizer) {
      if (shared.lost) throw shared.lost;
      const verify = watch();
      let errors: Promise<void> | undefined;
      try {
        const conversion = capture(picture);
        const isKey = settings.groupOfPictures ? frameInGroup % settings.groupOfPictures === 0 : keyFrames === 0;
        const qp = Math.max(10, chooseQuantizer(isKey) - (isKey ? KEY_OFFSET : 0));
        if (isKey) frameInGroup = 0;
        const header = createHeader(isKey, qp);
        if (isKey) ++keyFrames;
        ++frameInGroup;
        ++frames;

        const { chromaQp, vectors } = describeQuantizer(qp);
        const data = new Uint32Array(40);
        data.set([qp, chromaQp, +isKey, headerBits + (header.bits.length & 7), frames & 1]);
        new Float32Array(data.buffer)[5] = 2 ** ((qp - 12) / 6);
        new Float32Array(data.buffer)[6] = 2 ** ((chromaQp - qp) / 3);
        data[7] = UNSCALE[qp % 6][0];
        new Int32Array(data.buffer).set(vectors.flat(), 8);
        device.queue.writeBuffer(uniform, 0, data);
        for (const [name, start] of Object.entries(LISTS)) device.queue.writeBuffer(named.get(name)!, 0, start);

        const slot = free.pop() ?? createSlot();
        const commands = device.createCommandEncoder();
        if (slot.used) commands.clearBuffer(slot.bits, 0, slot.used);
        const pass = commands.beginComputePass();
        for (const { name, waves } of [...(conversion ? [step(conversion)] : []), ...steps[isKey ? "key" : "inter"]]) {
          pass.setPipeline(programs.get(name)!.pipeline);
          for (const { offset, groups: [x, y = 1], list } of waves) {
            pass.setBindGroup(0, groups.get(name) ?? slot.groups.get(name)!, offset === undefined ? [] : [offset]);
            if (list) pass.dispatchWorkgroupsIndirect(named.get(list.buffer)!, list.offset);
            else pass.dispatchWorkgroups(x, y);
          }
        }
        pass.end();
        const asked = guess;
        commands.copyBufferToBuffer(slot.bits, 0, slot.staging, 0, asked);
        device.queue.submit([commands.finish()]);
        errors = verify();

        return Promise.all([read(slot, header, asked), errors]).then(
          ([data]) => {
            free.push(slot);
            return { data, isKey };
          },
          async error => { throw await explain(error); },
        );
      } finally {
        if (!errors) verify().catch(() => {}); // The exception is on its way.
      }
    },

    async reconstruction() {
      const staging = createBuffer("staging", sizes.reference, MAP_READ | COPY_DST);
      const commands = device.createCommandEncoder();
      commands.copyBufferToBuffer(named.get("reference")!, 0, staging, 0, sizes.reference);
      device.queue.submit([commands.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const padded = new Uint8Array(staging.getMappedRange());
      const result = new Uint8Array(sizes.picture);
      let from = 0;
      let to = 0;
      for (const pad of [32, 16, 16]) {
        const [w, h] = [(columns * pad) / 2, (rows * pad) / 2];
        for (let y = 0; y < h; ++y, to += w) result.set(padded.subarray(from + (y + pad) * (w + pad * 2) + pad, from + (y + pad) * (w + pad * 2) + pad + w), to);
        from += (w + pad * 2) * (h + pad * 2);
      }
      staging.destroy();
      return result;
    },

    destroy,
  };
};
