// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// An optional step in Chromium between capturing a canvas and sending it to a worker. There,
// capturing is quick, but VideoFrame.copyTo makes workers wait for each other. So one more worker,
// shared by all encoders of the page, converts the frames on the GPU (see converters.ts). Until it is
// ready, and whenever anything goes wrong with it, the captured VideoFrame itself is sent on, as if
// this file did not exist.
import type { Captured, ConvertRequest, ConvertResponse } from "./protocol.js";
import { spawn, type Thread } from "./thread.js";
import type { ColorSpace, WorkerEncoderOptions } from "./types.js";

/** Captured frames that wait to be converted, or for an earlier one. Each takes four bytes per pixel on the GPU. */
const BACKLOG = 5;
/** Reads that show how long they take. No more are started at once before that, and until the converter is ready. */
const FIRST_READS = 3;
/** Smaller frames come back as quickly without a shader. */
const MIN_PIXELS = 640 * 360;
/**
 * Milliseconds that suffice for a frame that is in ordinary memory, as with `willReadFrequently`. A
 * shader would only be slower. In Chrome, those took 2 to 4 at 1080p, and all others at least 7.
 */
const plainCopy = (pixels: number): number => 1 + pixels * 2e-6;
/** Milliseconds beyond that which the workers have to lose before the converter is asked for. */
const PATIENCE = 10;
/** Milliseconds until the worker is stopped after its last encoder. The next one may follow soon. */
const LINGER = 2000;

/** One encoder's part of the shared worker. */
interface Client {
  opened(isUsable: boolean): void;
  converted(data?: ArrayBuffer): void;
}

const clients = new Map<number, Client>();
let nextId = 0;
let converters: Thread<ConvertRequest> | undefined;
let stopping: ReturnType<typeof setTimeout> | undefined;
/** Set after the worker failed as a whole. It would fail again. */
let isBroken = false;

const stop = () => {
  converters?.terminate();
  converters = undefined;
};

const connect = (worker: WorkerEncoderOptions["worker"], client: Client): { id: number; thread: NonNullable<typeof converters> } => {
  clearTimeout(stopping);
  converters ??= spawn<ConvertRequest, ConvertResponse>(
    worker,
    message => {
      const receiver = clients.get(message.id);
      if (message.type === "opened") receiver?.opened(message.isUsable);
      else receiver?.converted(message.data);
    },
    () => {
      isBroken = true;
      stop();
      clients.forEach(receiver => receiver.opened(false));
    },
  );
  const id = nextId++;
  clients.set(id, client);
  return { id, thread: converters };
};

const disconnect = (id: number): void => {
  if (!clients.delete(id)) return;
  converters?.postMessage({ type: "close", id }, []);
  if (!clients.size) stopping = setTimeout(stop, LINGER);
};

/** Whether it is 8-bit sRGB. A worker reads anything else in its own way, which the shader does not imitate. */
const isPlain = ({ format, colorSpace }: VideoFrame): boolean =>
  (format === "RGBX" || format === "BGRX") && colorSpace.primaries === "bt709" && colorSpace.transfer === "iec61966-2-1";

export interface GpuPath {
  /** To be called with the time a worker took to read a canvas, and whether the caller is held up. */
  measured(milliseconds: number, isHeldUp: boolean): void;
  /** Returns the frame converted if possible, or otherwise as it is. */
  convert(source: Captured, isCanvas: boolean): Captured | Promise<Captured>;
  /** Whether the caller should go on, with so many frames that no worker has read yet. */
  hasRoom(unread: number): boolean;
  destroy(): void;
}

/** If not `isAllowed`, frames only pass through. `createOutput` returns a buffer for an I420 frame. */
export const createGpuPath = (
  isAllowed: boolean,
  width: number,
  height: number,
  colorSpace: ColorSpace,
  worker: WorkerEncoderOptions["worker"],
  createOutput: () => ArrayBuffer,
): GpuPath => {
  // Only Chromium was measured, and its colors compared.
  let isIdle = isAllowed && width * height >= MIN_PIXELS && "userAgentData" in (globalThis.navigator ?? {});
  /** Whether there was a frame to convert at all, so that nobody else gets a worker. */
  let isWanted = false;
  let connection: ReturnType<typeof connect> | undefined;
  let isReady = false;
  const plain = plainCopy(width * height);
  let measurements = 0;
  let fastest = Infinity;
  let excess = 0;
  let hasHeldUp = false;
  /** One for each frame that is being converted. */
  const waiting: ((data?: ArrayBuffer) => void)[] = [];

  const close = () => {
    isReady = false;
    if (connection) disconnect(connection.id);
    connection = undefined;
    waiting.splice(0).forEach(resolve => resolve());
  };

  return {
    measured(milliseconds, isHeldUp) {
      if (!isWanted) return;
      ++measurements;
      fastest = Math.min(fastest, milliseconds); // The first one is slow everywhere.
      excess += Math.max(0, milliseconds - plain);
      hasHeldUp ||= isHeldUp;
      if (!isIdle || !hasHeldUp || measurements < FIRST_READS || fastest < plain || excess < PATIENCE) return;
      isIdle = false;
      if (isBroken) return;
      connection = connect(worker, {
        opened(isUsable) {
          isReady = isUsable;
          if (!isUsable) close();
        },
        converted(data) {
          if (data) waiting.shift()?.(data);
          else close();
        },
      });
      connection.thread.postMessage({ type: "open", id: connection.id, width, height, colorSpace }, []);
    },

    convert(source, isCanvas) {
      if (!isCanvas || !("colorSpace" in source) || !isPlain(source)) return source;
      isWanted = true;
      if (!isReady) return source;
      const frame = source.clone();
      const output = createOutput();
      connection!.thread.postMessage({ type: "convert", id: connection!.id, frame, output }, [frame, output]);
      return new Promise<ArrayBuffer | undefined>(resolve => waiting.push(resolve)).then(data => {
        if (!data) return source;
        source.close();
        return { data, format: "i420", reuse: true };
      });
    },

    hasRoom(unread) {
      const isUndecided = connection ? !isReady : isIdle && isWanted && measurements < FIRST_READS;
      return waiting.length < BACKLOG && !(isUndecided && unread > FIRST_READS);
    },

    destroy: close,
  };
};
