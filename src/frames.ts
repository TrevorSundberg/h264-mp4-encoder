// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
import { FORMATS, frameSize, outOfMemory, type Native } from "./native.js";
import { matrixOf } from "./settings.js";
import type { PixelFormat, VideoSettings } from "./types.js";

/** The settings that may differ from frame to frame. */
export type Rate = Pick<VideoSettings, "speed" | "quantizationParameter" | "kbps" | "frameRate">;

export interface Packet {
  data: Uint8Array<ArrayBuffer>;
  isKey: boolean;
}

/** One native encoder: raw frames in, H.264 access units out. */
export interface FrameEncoder {
  /** Where to write the next frame, valid until the next call. */
  input(format: PixelFormat): Uint8Array;
  setRate(rate: Rate): void;
  /** Encodes what was written to `input`. */
  encode(format: PixelFormat): Packet;
  /** Moves what was written to `input` into a queue of the caller's, returning a handle. */
  store(format: PixelFormat): number;
  /** Encodes and frees a stored frame. */
  encodeStored(stored: number): Packet;
  beginGroup(index: number): void;
  destroy(): void;
  parameterSets(): { sps: Uint8Array<ArrayBuffer>; pps: Uint8Array<ArrayBuffer> };
}

export const createFrameEncoder = (native: Native, settings: VideoSettings): FrameEncoder => {
  const { width, height } = settings;
  const encoder = native.hme_encoder_create(
    width, height, settings.groupOfPictures, +settings.temporalDenoise, matrixOf(settings), settings.frameRate, settings.kbps,
  );
  if (!encoder) throw new Error(`Cannot create a ${width}x${height} encoder: too large, or out of memory`);

  const copy = (pointer: number, size: number) => native.view(pointer, size).slice() as Uint8Array<ArrayBuffer>;
  const packet = (size: number): Packet => {
    if (size < 0) throw size === -2 ? outOfMemory() : new Error("Encoding failed");
    return { data: copy(native.hme_encoder_output(encoder), size), isKey: !!native.hme_encoder_is_key(encoder) };
  };

  return {
    input(format) {
      const pointer = native.hme_encoder_input(encoder, FORMATS.indexOf(format));
      if (!pointer) throw outOfMemory();
      return native.view(pointer, frameSize(width, height, format));
    },
    setRate(rate) {
      native.hme_encoder_rate(encoder, rate.speed, rate.quantizationParameter, rate.kbps, rate.frameRate, settings.desiredNaluBytes);
    },
    encode: format => packet(native.hme_encoder_encode(encoder, FORMATS.indexOf(format))),
    store(format) {
      const stored = native.hme_encoder_store(encoder, FORMATS.indexOf(format));
      if (!stored) throw outOfMemory();
      return stored;
    },
    encodeStored(stored) {
      const result = packet(native.hme_encoder_encode_stored(encoder, stored));
      native.hme_free(stored);
      return result;
    },
    beginGroup: index => native.hme_encoder_begin_group(encoder, index),
    destroy: () => native.hme_encoder_destroy(encoder),
    parameterSets: () => ({
      sps: copy(native.hme_encoder_sps(encoder), native.hme_encoder_sps_size(encoder)),
      pps: copy(native.hme_encoder_pps(encoder), native.hme_encoder_pps_size(encoder)),
    }),
  };
};
