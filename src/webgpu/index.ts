// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// The backend "webgpu", dist/h264-mp4-encoder.webgpu.min.js. Pages and apps load it next to the library.
import type { Rate } from "../frames.js";
import { evenSize } from "../settings.js";
import type { VideoSettings } from "../types.js";
import { openDevice } from "./device.js";
import { createShaderEncoder, type EncodedFrame, type Picture } from "./encoder.js";
import { createRateControl } from "./rate.js";
import { register } from "./registry.js";

export type { Picture };

export interface WebGpuEncoder {
  /** Captures the picture before this returns. If that throws, nothing was added. */
  add(picture: Picture, rate: Rate): void;
  destroy(): void;
}

export type WebGpuFrame = EncodedFrame & { index: number; sets?: { sps: Uint8Array; pps: Uint8Array } };

/** `onFrame` gets the frames in order. `delay` is how many the caller lets wait at a time. */
export const createWebGpuEncoder = async (
  settings: VideoSettings,
  delay: number,
  onFrame: (frame: WebGpuFrame) => void,
  onFailure: (error: Error) => void,
): Promise<WebGpuEncoder> => {
  const { width, height, groupOfPictures } = settings;
  const video = evenSize(settings);
  const shared = await openDevice();
  const encoder = await createShaderEncoder(shared, width, height, settings);
  const control = createRateControl(video.width * video.height, groupOfPictures, delay);
  if (shared.lost) throw shared.lost;
  shared.listeners.add(onFailure);

  let added = 0;
  let isDestroyed = false;
  let last = Promise.resolve();
  return {
    add(picture, { kbps, frameRate, quantizationParameter }) {
      const encoded = encoder.encode(picture, isKey => (kbps ? control.next(isKey, kbps, frameRate) : quantizationParameter));
      const index = added++;
      encoded.catch(() => {}); // Handled below, once it is its turn.
      last = last.then(async () => {
        const { data, isKey } = await encoded;
        if (isDestroyed) return;
        if (kbps) control.done(data.length * 8);
        onFrame({ index, data, isKey, sets: isKey ? encoder.parameterSets : undefined });
      });
      last.catch(onFailure);
    },
    destroy() {
      isDestroyed = true;
      shared.listeners.delete(onFailure);
      encoder.destroy();
    },
  };
};

register(createWebGpuEncoder);
