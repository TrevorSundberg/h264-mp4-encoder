// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// The backend "webgpu" is a file of its own, which registers itself here. It is not loaded with
// import(), as bundlers then make a second file for everyone, and some of their formats allow only one.
import type { createWebGpuEncoder } from "./index.js";

/** Every way to load the library has its own copy of it, but they share this. Versions do not mix. */
const KEY = Symbol.for(`h264-mp4-encoder ${VERSION} webgpu`);
const registry = globalThis as { [KEY]?: typeof createWebGpuEncoder };

export const register = (create: typeof createWebGpuEncoder): void => {
  registry[KEY] = create;
};

export const getWebGpu = (): typeof createWebGpuEncoder => {
  const create = registry[KEY];
  if (create) return create;
  throw new Error(`The backend "webgpu" is a separate file. Add import "h264-mp4-encoder/webgpu", or a <script> with dist/h264-mp4-encoder.webgpu.min.js of version ${VERSION}.`);
};
