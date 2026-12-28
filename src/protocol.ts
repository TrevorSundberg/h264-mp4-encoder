// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
import type { Sound, SoundTrack } from "./audio.js";
import type { Rate } from "./frames.js";
import type { ColorSpace, PixelFormat, VideoSettings } from "./types.js";

/** `onData` is a function, which cannot be sent to a worker, and only matters to the container. */
export type WorkerSettings = Omit<VideoSettings, "onData">;

/** A kind of VideoEncoder that was found to work. Everything else follows from the settings. */
export interface BrowserChoice {
  hardwareAcceleration: "prefer-hardware" | "prefer-software";
  /** The first four digits of the codec string; the level follows. */
  profile: string;
  latencyMode: LatencyMode;
  scalabilityMode?: string;
  /** Whether it can hold the quality constant. */
  quantizer: boolean;
}

export interface ProbeResult {
  /** Undefined if there is no usable encoder. */
  choice?: BrowserChoice;
  /** Per frame. */
  milliseconds: number;
  /** The time ran out before all encoders were tried. */
  isLate: boolean;
}

/** A frame that can be transferred. With `reuse`, the worker sends the buffer back. */
export type Captured = ImageBitmap | VideoFrame | { data: ArrayBuffer; format: PixelFormat; reuse?: boolean };

/** Sent to a worker. */
export type Request =
  | { type: "start"; module: WebAssembly.Module; settings: WorkerSettings }
  /** Measures our encoder. Answered with "measured". */
  | { type: "measure" }
  /** Looks for an encoder of the browser. Answered with "probed". */
  | { type: "probe"; groupOfPictures: number; budget?: number }
  /** Encodes with the browser from now on, and with `recover`, with ours after a failure. */
  | { type: "browser"; choice: BrowserChoice; groupOfPictures: number; recover: boolean }
  /** No more frames follow. */
  | { type: "finish" }
  | {
      type: "frame";
      index: number;
      /** Set on the first frame of a group. */
      group?: number;
      rate: Rate;
      source: Captured;
    }
  /** Sent to a worker that only encodes audio, before anything else. */
  | { type: "openSounds"; module: WebAssembly.Module; track: SoundTrack }
  /** Both are answered with "sounds". */
  | { type: "sound"; sound: Sound }
  | { type: "finishSounds" };

/** An encoded piece of audio. `duration` is in seconds. */
export interface SoundPacket {
  data: Uint8Array<ArrayBuffer>;
  duration: number;
}

/** Sent by a worker. */
export type Response =
  | { type: "ready" }
  /** Milliseconds per frame. */
  | { type: "measured"; milliseconds: number }
  | { type: "probed"; result: ProbeResult }
  /** The browser's encoder failed, and ours goes on in its place. */
  | { type: "recovered" }
  /** The frame was copied into the worker; its buffer comes back for reuse. `copyTime` is how long VideoFrame.copyTo took. */
  | { type: "taken"; buffer?: ArrayBuffer; copyTime?: number }
  | {
      type: "packet";
      index: number;
      data: Uint8Array<ArrayBuffer>;
      isKey: boolean;
      /** With key frames. */
      sets?: { sps: Uint8Array; pps: Uint8Array };
    }
  /** `size` is that of the raw samples. */
  | { type: "sounds"; packets: SoundPacket[]; size: number }
  | { type: "error"; error: Error };

/** Sent to the worker that converts canvases for all encoders. It has the same script. */
export type ConvertRequest =
  /** Answered with "opened". Encoders that use it at the same time have different ids. */
  | { type: "open"; id: number; width: number; height: number; colorSpace: ColorSpace }
  /** Answered with "converted", in the same order. `output` has room for an I420 frame. */
  | { type: "convert"; id: number; frame: VideoFrame; output: ArrayBuffer }
  | { type: "close"; id: number };

export type ConvertResponse =
  | { type: "opened"; id: number; isUsable: boolean }
  /** Without data if it failed. */
  | { type: "converted"; id: number; data?: ArrayBuffer };
