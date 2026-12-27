// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Decides on the calling thread whether the workers use our encoder or the browser's.
import type { BrowserChoice, Request, Response, WorkerSettings } from "./protocol.js";
import type { Thread } from "./thread.js";
import type { Backend, VideoSettings } from "./types.js";
import { getWebGpu } from "./webgpu/registry.js";

type Worker = Thread<Request>;
/** Sends a request to some workers and collects one answer from each. */
export type Ask = (threads: Worker[], request: Request) => Promise<Response[]>;

const BACKENDS: readonly Backend[] = ["wasm", "webcodecs", "webgpu", "auto"];
/** Milliseconds that "auto" may look for an encoder of the browser. */
const BUDGET = 600;
/** How often to look again if that was not enough time. */
const ATTEMPTS = 2;
/** Milliseconds per frame at which looking for something faster takes as long as encoding 10 seconds of video. */
const FAST = 3;
/** How much faster the browser must be to give up output that is the same everywhere. */
const ADVANTAGE = 0.8;

/** What was found on this page. An undefined choice means our encoder. */
const known = new Map<string, { choice?: BrowserChoice; attempts: number }>();

/** After a failure, "auto" does not use this encoder again on this page. */
export const distrust = (choice?: BrowserChoice): void => {
  for (const entry of known.values()) if (entry.choice === choice) Object.assign(entry, { choice: undefined, attempts: ATTEMPTS });
};

/** Whether the browser knows its hardware, which takes a second or more the first time in Chrome. */
let isHardwareKnown: boolean | undefined;
const askForHardware = (): void => {
  isHardwareKnown = false;
  const answer = () => { isHardwareKnown = true; };
  VideoEncoder.isConfigSupported({ codec: "avc1.64001F", width: 1280, height: 720, hardwareAcceleration: "prefer-hardware" }).then(answer, answer);
};

export const checkBackend = (backend: Backend): void => {
  if (!BACKENDS.includes(backend)) throw new RangeError(`backend must be "wasm", "webcodecs", "webgpu" or "auto", not ${String(backend)}`);
  if (backend === "webcodecs" && typeof VideoEncoder === "undefined") {
    throw new Error('There is no WebCodecs VideoEncoder here. It needs a recent browser and a page from https or localhost. Use the backend "auto" or "wasm" instead.');
  }
  if (backend === "webgpu" && !globalThis.navigator?.gpu) {
    throw new Error('There is no WebGPU here. It needs a recent browser and a page from https or localhost. Use the backend "wasm" instead.');
  }
  if (backend === "webgpu") getWebGpu();
  if (backend === "auto" && isHardwareKnown === undefined && typeof VideoEncoder !== "undefined") askForHardware();
};

const probe = async (ask: Ask, worker: Worker, groupOfPictures: number, budget?: number) => {
  const [answer] = await ask([worker], { type: "probe", groupOfPictures, budget });
  return (answer as Extract<Response, { type: "probed" }>).result;
};

/** The encoder of the browser to use, or undefined for ours. It would get groups of `groupOfPictures`. */
export const chooseBackend = async (backend: Backend, settings: VideoSettings, groupOfPictures: number, workers: Worker[], ask: Ask): Promise<BrowserChoice | undefined> => {
  if (backend === "wasm" || backend === "webgpu" || typeof VideoEncoder === "undefined") return;
  const { width, height, frameRate, kbps, speed }: WorkerSettings = settings;
  const isConstantQuality = !kbps;
  const key = [backend, width, height, frameRate, isConstantQuality, groupOfPictures, ...(backend === "auto" ? [speed, workers.length] : [])].join();
  const before = known.get(key);
  if (before && (before.choice || before.attempts >= ATTEMPTS)) return before.choice;

  if (backend === "webcodecs") {
    const { choice } = await probe(ask, workers[0], groupOfPictures);
    if (!choice) throw new Error(`This browser has no usable WebCodecs encoder for H.264 at ${width}x${height}. Use the backend "auto" or "wasm" instead.`);
    known.set(key, { choice, attempts: 1 });
    return choice;
  }

  // All at once, because they share the memory and the processor when they encode, too.
  const measured = (await ask(workers, { type: "measure" })) as Extract<Response, { type: "measured" }>[];
  const ours = 1 / measured.reduce((perMillisecond, { milliseconds }) => perMillisecond + 1 / milliseconds, 0);
  const isWorthIt = ours > FAST;
  // Better start now with ours than wait. The next encoder of this page will know.
  if (isWorthIt && !isHardwareKnown) return;
  const found = isWorthIt ? await probe(ask, workers[0], groupOfPictures, BUDGET) : undefined;
  const choice = found && found.milliseconds < ours * ADVANTAGE ? found.choice : undefined;
  known.set(key, { choice, attempts: found?.isLate ? (before?.attempts ?? 0) + 1 : ATTEMPTS });
  return choice;
};
