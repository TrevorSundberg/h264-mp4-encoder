// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
import type { VideoSettings } from "./types.js";

export const DEFAULTS: VideoSettings = {
  width: 0,
  height: 0,
  frameRate: 30,
  kbps: 0,
  speed: 0,
  quantizationParameter: 33,
  groupOfPictures: 20,
  temporalDenoise: false,
  desiredNaluBytes: 0,
  colorSpace: "bt709",
  onData: null,
};

/** The largest side whose motion vectors fit H.264's 16-bit quarter pixels. */
const MAX_SIDE = 8176;
/** The most that H.264 allows in our encoder's profile. More is accepted, as in version 1, but makes no difference. */
export const MAX_KBPS = 800000;

const integer = (settings: VideoSettings, name: keyof VideoSettings, low: number, high: number): void => {
  const value = settings[name];
  if (!Number.isInteger(value) || (value as number) < low || (value as number) > high) {
    throw new RangeError(`${name} must be an integer from ${low} to ${high}, not ${String(value)}`);
  }
};

const positive = (name: string, value: number): void => {
  if (!(value > 0 && value < Infinity)) throw new RangeError(`${name} must be greater than 0, not ${String(value)}`);
};

/** Checks the settings that may change between frames. */
export const checkRate = (settings: VideoSettings): void => {
  positive("frameRate", settings.frameRate);
  integer(settings, "kbps", 0, 0x7fffffff);
  integer(settings, "speed", 0, 10);
  integer(settings, "quantizationParameter", 10, 51);
};

export const checkSettings = (settings: VideoSettings): void => {
  integer(settings, "width", 1, MAX_SIDE);
  integer(settings, "height", 1, MAX_SIDE);
  checkRate(settings);
  integer(settings, "groupOfPictures", 0, 0x7fffffff);
  integer(settings, "desiredNaluBytes", 0, 0x7fffffff);
  if (settings.colorSpace !== "bt709" && settings.colorSpace !== "bt601") {
    throw new RangeError(`colorSpace must be "bt709" or "bt601", not ${String(settings.colorSpace)}`);
  }
};

export const checkDuration = (duration: number | undefined): void => {
  if (duration !== undefined) positive("duration", duration);
};

/**
 * The size of the video for frames of any size. H.264 has one color for each 2x2 pixels, so its sizes
 * are even. The last column or row of an odd frame is repeated.
 */
export const evenSize = <T extends Pick<VideoSettings, "width" | "height">>(settings: T): T => ({
  ...settings, width: settings.width + (settings.width & 1), height: settings.height + (settings.height & 1),
});

export const matrixOf = (settings: VideoSettings): number => (settings.colorSpace === "bt601" ? 0 : 1);
