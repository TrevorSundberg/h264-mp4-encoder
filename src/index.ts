// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
import { createH264MP4Encoder } from "./encoder.js";
import { createH264MP4WorkerEncoder } from "./worker-encoder.js";

export type * from "./types.js";
export { createH264MP4Encoder, createH264MP4WorkerEncoder };
/** For `import HME from`, the only way to import version 1 from an ES module in Node. */
export default { createH264MP4Encoder, createH264MP4WorkerEncoder };
