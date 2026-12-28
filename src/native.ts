// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
import embedded from "../build/simd.wasm";
import type { PixelFormat, WasmSource } from "./types.js";

/** The exports declared in native/hme.h. Pointers and sizes are plain numbers. */
interface Exports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  hme_alloc(size: number): number;
  hme_free(pointer: number): void;
  hme_encoder_create(width: number, height: number, gop: number, denoise: number, matrix: number, fps: number, kbps: number): number;
  hme_encoder_destroy(encoder: number): void;
  hme_encoder_rate(encoder: number, speed: number, qp: number, kbps: number, fps: number, naluBytes: number): void;
  hme_encoder_input(encoder: number, format: number): number;
  hme_encoder_begin_group(encoder: number, index: number): void;
  hme_encoder_encode(encoder: number, format: number): number;
  hme_encoder_store(encoder: number, format: number): number;
  hme_encoder_encode_stored(encoder: number, stored: number): number;
  hme_encoder_output(encoder: number): number;
  hme_encoder_is_key(encoder: number): number;
  hme_encoder_sps(encoder: number): number;
  hme_encoder_sps_size(encoder: number): number;
  hme_encoder_pps(encoder: number): number;
  hme_encoder_pps_size(encoder: number): number;
  hme_muxer_create(): number;
  hme_muxer_destroy(muxer: number): void;
  hme_muxer_video(muxer: number, width: number, height: number, matrix: number, sps: number, spsSize: number, pps: number, ppsSize: number): number;
  hme_muxer_audio(muxer: number, codec: number, sampleRate: number, channels: number, delay: number, config: number, configSize: number): number;
  hme_muxer_sample(muxer: number, track: number, size: number, seconds: number, isKey: number): number;
  hme_muxer_faststart(muxer: number): number;
  hme_muxer_init_segment(muxer: number): number;
  hme_muxer_fragment(muxer: number): number;
  hme_muxer_output(muxer: number): number;
  hme_audio_create(codec: number, rate: number, channels: number, bitrate: number): number;
  hme_audio_destroy(audio: number): void;
  hme_audio_source(audio: number, rate: number, channels: number, speakers: number): number;
  hme_audio_add(audio: number, data: number, frames: number, format: number, planar: number, bigEndian: number): number;
  hme_audio_finish(audio: number): number;
  hme_audio_encode(audio: number): number;
  hme_audio_output(audio: number): number;
  hme_audio_duration(audio: number): number;
  hme_audio_config(audio: number): number;
  hme_audio_config_size(audio: number): number;
  hme_audio_rate(audio: number): number;
  hme_audio_channels(audio: number): number;
  hme_audio_delay(audio: number): number;
}

export interface Native extends Exports {
  /** A view of linear memory, valid until the next call that may allocate. */
  view(pointer: number, size: number): Uint8Array;
}

export const FORMATS: readonly PixelFormat[] = ["rgba", "bgra", "i420", "nv12", "rgb", "bgr"];
const PIXEL_BYTES: Partial<Record<PixelFormat, number>> = { rgba: 4, bgra: 4, rgb: 3, bgr: 3 };

/** The chroma planes of an odd size have a column or row for the last pixels, too. */
export const frameSize = (width: number, height: number, format: PixelFormat): number =>
  PIXEL_BYTES[format] ? width * height * PIXEL_BYTES[format] : width * height + 2 * Math.ceil(width / 2) * Math.ceil(height / 2);

/** Unpacks the embedded WebAssembly: gzip, which halves the size of the script, in base64. */
const unpack = (text: string): Promise<ArrayBuffer> => {
  const bytes = Uint8Array.from(atob(text), character => character.charCodeAt(0));
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
};

const download = async (source: string | URL | Response): Promise<BufferSource> => {
  if (!(source instanceof Response)) {
    // Node's fetch cannot read files, which is where the slim build finds its .wasm in Node.
    const files = String(source).startsWith("file:") ? globalThis.process?.getBuiltinModule?.("node:fs/promises") : undefined;
    if (files) return files.readFile(new URL(source));
  }
  const response = source instanceof Response ? source : await fetch(source);
  if (!response.ok) throw new Error(`Cannot load the WebAssembly from ${response.url}: HTTP ${response.status}`);
  // Not compileStreaming, which rejects servers that send the wrong MIME type.
  return response.arrayBuffer();
};

const compile = async (source: WasmSource): Promise<WebAssembly.Module> => {
  if (source instanceof WebAssembly.Module) return source;
  const isRemote = typeof source === "string" || source instanceof URL || source instanceof Response;
  const bytes = isRemote ? await download(source) : source;
  try {
    return await WebAssembly.compile(bytes);
  } catch (error) {
    throw new Error(
      `Cannot compile the WebAssembly: ${(error as Error).message}. If this engine lacks SIMD, pass { wasm } with the URL of h264-mp4-encoder/scalar.wasm.`,
      { cause: error },
    );
  }
};

let embeddedModule: Promise<WebAssembly.Module> | undefined;

/** Compiles a module. The embedded one is compiled once and shared. */
export const loadModule = (source?: WasmSource): Promise<WebAssembly.Module> => {
  if (source) return compile(source);
  if (!embeddedModule) {
    embeddedModule = typeof embedded === "string" ? unpack(embedded).then(compile) : compile(embedded);
    // Allow another attempt after a failure, instead of failing forever.
    embeddedModule.catch(() => (embeddedModule = undefined));
  }
  return embeddedModule;
};

/** Every encoder has an instance of its own, so dropping the encoder releases all of its memory. */
export const instantiate = async (module: WebAssembly.Module): Promise<Native> => {
  const { exports } = await WebAssembly.instantiate(module);
  const native = exports as unknown as Exports;
  native._initialize();
  return { ...native, view: (pointer, size) => new Uint8Array(native.memory.buffer, pointer >>> 0, size) };
};

export const outOfMemory = (): Error => new Error("Out of memory");

export const toBytes = (data: ArrayBufferLike | ArrayBufferView): Uint8Array =>
  ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
