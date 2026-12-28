// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Encodes groups of pictures in parallel. Each group starts with a key frame and refers to
// nothing outside itself, so separate workers with separate memories can encode them. This needs
// neither SharedArrayBuffer nor the cross-origin isolation headers that come with it.
import { readSound } from "./audio.js";
import { checkBackend, chooseBackend, distrust, type Ask } from "./backend.js";
import { flatten, grabCanvas, readPixels } from "./canvas.js";
import { createContainer, type Container } from "./container.js";
import type { Rate } from "./frames.js";
import { createGpuPath } from "./gpu.js";
import { FORMATS, frameSize, instantiate, loadModule, toBytes } from "./native.js";
import { createPageCapture } from "./page-canvas.js";
import type { BrowserChoice, Captured, Request, Response } from "./protocol.js";
import { checkDuration, checkRate, checkSettings, DEFAULTS } from "./settings.js";
import { spawn, type Thread } from "./thread.js";
import type { CanvasLike, FrameSource, H264MP4WorkerEncoder, PixelFormat, RawFrame, VideoSettings, WorkerEncoderOptions } from "./types.js";
import type { Picture, WebGpuEncoder } from "./webgpu/index.js";
import { getWebGpu } from "./webgpu/registry.js";

/** Converted frames waiting for their turn to be encoded. */
const MAX_QUEUED_BYTES = 512 * 1024 * 1024;
/** Raw frames sent to a worker that is still busy with the previous one. */
const MAX_UNREAD_BYTES = 128 * 1024 * 1024;
/** Raw audio that may wait for its worker. */
const MAX_UNHEARD_BYTES = 16 * 1024 * 1024;

/** Frames that the backend "webgpu" works on at the same time. More of them take memory without being faster. */
const MAX_ON_GPU = 3;
/**
 * WebKit on Linux turns a VideoFrame of a WebGL canvas upside down, but not one of a 2D canvas on
 * which it was drawn. Chromium claims to be version 537.36 of WebKit.
 */
const IS_WEBKIT = /AppleWebKit\/(?!537\.36)/.test(globalThis.navigator?.userAgent);

/** The class name, which unlike instanceof also works for objects from an iframe. */
const kindOf = (source: unknown): string => Object.prototype.toString.call(source).slice(8, -1);
const isCanvas = (source: FrameSource): source is CanvasLike => ["HTMLCanvasElement", "OffscreenCanvas"].includes(kindOf(source));
const isBitmap = (source: FrameSource): source is ImageBitmap => kindOf(source) === "ImageBitmap";
const isVideoFrame = (source: FrameSource): source is VideoFrame => kindOf(source) === "VideoFrame";
const isImageData = (source: FrameSource): source is ImageData => kindOf(source) === "ImageData";

const MAX_DEFAULT_WORKERS = 8;
const defaultWorkers = (): number => Math.max(1, Math.min(MAX_DEFAULT_WORKERS, (globalThis.navigator?.hardwareConcurrency ?? 2) - 1));

/** Constructs an encoder that runs in worker threads, once all of them are ready. */
export const createH264MP4WorkerEncoder = async (options: WorkerEncoderOptions): Promise<H264MP4WorkerEncoder> => {
  const settings: VideoSettings = { ...DEFAULTS };
  for (const name of Object.keys(DEFAULTS) as (keyof VideoSettings)[]) {
    if (options[name] !== undefined) (settings as unknown as Record<string, unknown>)[name] = options[name];
  }
  checkSettings(settings);
  const wantedBackend = options.backend ?? "wasm";
  checkBackend(wantedBackend);
  const usesShaders = wantedBackend === "webgpu";
  const { width, height } = settings;
  const wanted = options.workers ?? defaultWorkers();
  if (!Number.isInteger(wanted) || wanted < 1) throw new RangeError(`workers must be a positive integer, not ${String(options.workers)}`);
  if (options.maxQueuedFrames !== undefined && !(options.maxQueuedFrames >= 0)) {
    throw new RangeError(`maxQueuedFrames must be a positive number, not ${String(options.maxQueuedFrames)}`);
  }
  if (options.groupOfPictures === undefined && !usesShaders) {
    // A worker is idle while the queue has no group for it. Above 1080p, full groups for all of
    // them do not fit, so make the groups shorter. This assumes 8 workers and not `wanted`, so that
    // the file does not depend on the machine.
    const fitting = Math.floor(MAX_QUEUED_BYTES / (width * height * 1.5) / MAX_DEFAULT_WORKERS);
    settings.groupOfPictures = Math.max(5, Math.min(DEFAULTS.groupOfPictures, fitting));
  }
  let { groupOfPictures } = settings;
  const maxQueued = usesShaders
    ? Math.min(MAX_ON_GPU, options.maxQueuedFrames ?? MAX_ON_GPU)
    : Math.max(
        wanted,
        options.maxQueuedFrames ?? Math.min(groupOfPictures ? wanted * groupOfPictures : 60, Math.floor(MAX_QUEUED_BYTES / (width * height * 1.5))),
      );
  // Without key frames there is only one group, which only one worker can encode. Otherwise, more
  // workers than groups in the queue would only take memory: each keeps enough for a whole group.
  let count = usesShaders ? 0 : groupOfPictures && wantedBackend !== "webcodecs" ? Math.min(wanted, Math.ceil(maxQueued / groupOfPictures) + 1) : 1;

  const maxUnread = Math.max(2, Math.floor(MAX_UNREAD_BYTES / (width * height * 4)));

  const module = await loadModule(options.wasm);
  /** Holds the whole video, so it is let go as soon as nobody needs it. */
  let container: Container | undefined = createContainer(await instantiate(module), settings);

  let failure: Error | undefined;
  let finished = false;
  let added = 0;
  let sent = 0;
  let taken = 0;
  let written = 0;
  /** Encoded frames waiting for an earlier one from another worker. */
  const packets = new Map<number, Extract<Response, { type: "packet" }>>();
  /** What is known about each frame before it is encoded. `sounds` is how many sounds a fragment must have before it ends here. */
  const notes: { duration: number | undefined; sounds: number }[] = [];
  /** Buffers of raw frames, reused because allocating megabytes per frame is slow. */
  const pool: ArrayBuffer[] = [];
  const waiting: { until: () => boolean; resolve: () => void; reject: (error: Error) => void }[] = [];
  const threads: Thread<Request>[] = [];
  let backend: H264MP4WorkerEncoder["backend"] = "wasm";
  let choice: BrowserChoice | undefined;
  const answers: Response[] = [];
  let shaders: WebGpuEncoder | undefined;
  /** Encodes audio. It starts with the first sound. */
  let soundThread: Thread<Request> | undefined;
  let soundsSent = 0;
  let soundsDone = 0;
  /** Bytes of raw audio that are not encoded yet. */
  let unheard = 0;

  /** A reused buffer where possible. */
  const takeBuffer = (size: number): ArrayBuffer => {
    const reusable = pool.findIndex(candidate => candidate.byteLength === size);
    return reusable < 0 ? new ArrayBuffer(size) : pool.splice(reusable, 1)[0];
  };

  const stop = () => {
    gpu.destroy();
    canvases?.destroy();
    shaders?.destroy();
    threads.forEach(thread => thread.terminate());
    soundThread?.terminate();
    pool.length = 0;
    packets.clear();
  };
  const fail = (error: Error) => {
    failure ??= error;
    container = undefined;
    stop();
    waiting.splice(0).forEach(({ reject }) => reject(failure!));
  };
  const { colorSpace } = settings;
  const usesGpu = (options.gpu ?? true) && !usesShaders;
  const createYuv = () => takeBuffer(frameSize(width, height, "i420"));
  const gpu = createGpuPath(usesGpu, width, height, colorSpace, options.worker, createYuv);
  const canvases = usesGpu ? createPageCapture(width, height, colorSpace, createYuv) : undefined;
  /** Resolves once `until` holds, and rejects if anything fails first. */
  const wait = (until: () => boolean): Promise<void> =>
    failure ? Promise.reject(failure) : until() ? Promise.resolve() : new Promise((resolve, reject) => waiting.push({ until, resolve, reject }));
  const wake = () => {
    for (let i = waiting.length - 1; i >= 0; --i) {
      if (waiting[i].until()) waiting.splice(i, 1)[0].resolve();
    }
  };

  /** Captured frames that wait for their own pixels, or for those of an earlier one. */
  let late = 0;
  let last: Promise<void> = Promise.resolve();
  /** Sends the frames in the order of the calls. One whose capture fails is not part of the video. */
  const inOrder = (captured: Captured | Promise<Captured>, send: (captured: Captured) => void): Promise<void> | undefined => {
    if (!(captured instanceof Promise) && !late) {
      send(captured);
      return;
    }
    ++late;
    if (captured instanceof Promise) captured.catch(() => {}); // Handled below, but maybe not at once.
    const passed = last.then(() => captured).then(send).finally(() => --late);
    last = passed.catch(() => {});
    return passed;
  };

  /** Adds the frames that are complete to the video, in their order. */
  const write = () => {
    // A key frame ends a fragment, so it waits for the sound that was added before it.
    for (let packet; (packet = packets.get(written)) && !(packet.isKey && notes[written].sounds > soundsDone); ++written) {
      packets.delete(written);
      if (packet.sets) container!.setVideo(packet.sets.sps, packet.sets.pps);
      container!.addVideo(packet.data, packet.isKey, notes[written].duration);
    }
  };

  let ready = 0;
  const receive = (message: Response) => {
    if (failure) return;
    switch (message.type) {
      case "ready":
        ++ready;
        break;
      case "taken":
        ++taken;
        if (message.buffer) pool.push(message.buffer);
        if (message.copyTime) gpu.measured(message.copyTime, !finished && waiting.length > 0);
        break;
      case "packet":
        packets.set(message.index, message);
        break;
      case "measured":
      case "probed":
        answers.push(message);
        break;
      case "sounds":
        ++soundsDone;
        unheard -= message.size;
        message.packets.forEach(({ data, duration }) => container!.addSound(data, duration));
        break;
      case "recovered":
        backend = "wasm";
        distrust(choice);
        break;
      case "error":
        return fail(message.error);
    }
    try {
      write();
    } catch (error) {
      return fail(error as Error); // Thrown by the caller's onData, for example.
    }
    wake();
  };

  try {
    if (usesShaders) {
      shaders = await getWebGpu()(settings, maxQueued, frame => receive({ type: "packet", ...frame }), fail).catch(error => {
        throw new Error(`The backend "webgpu" cannot start: ${error.message}. Use "wasm" instead.`, { cause: error });
      });
      backend = "webgpu";
    }
    const { onData: _, ...workerSettings } = settings;
    for (let i = 0; i < count; ++i) {
      const thread = spawn<Request, Response>(options.worker, receive, fail);
      threads.push(thread);
      thread.postMessage({ type: "start", module, settings: workerSettings }, []);
    }
    await wait(() => ready === count);
    const ask: Ask = async (some, request) => {
      some.forEach(thread => thread.postMessage(request, []));
      await wait(() => answers.length === some.length);
      return answers.splice(0);
    };
    // Shorter groups are for keeping many workers busy. The browser's encoder is only one.
    const browserGroup = options.groupOfPictures ?? DEFAULTS.groupOfPictures;
    choice = await chooseBackend(wantedBackend, settings, browserGroup, threads, ask);
    if (choice) {
      backend = "webcodecs";
      threads.splice(1).forEach(thread => thread.terminate());
      count = 1;
      groupOfPictures = settings.groupOfPictures = browserGroup;
      threads[0].postMessage({ type: "browser", choice, groupOfPictures, recover: wantedBackend === "auto" }, []);
    }
  } catch (error) {
    stop();
    throw error;
  }

  const ensureOpen = () => {
    if (failure) throw failure;
    if (finished) throw new Error("The video is already finished");
  };

  const checkSize = (what: string, sourceWidth: number, sourceHeight: number) => {
    if (sourceWidth !== width || sourceHeight !== height) {
      throw new RangeError(`The ${what} is ${sourceWidth}x${sourceHeight}, but the video is ${width}x${height}`);
    }
  };

  /** A transferable copy of raw pixels. */
  const copyPixels = (bytes: Uint8Array | Uint8ClampedArray): ArrayBuffer => {
    const buffer = takeBuffer(bytes.length);
    new Uint8Array(buffer).set(bytes);
    return buffer;
  };

  const readRaw = ({ data, format }: RawFrame): { bytes: Uint8Array; format: PixelFormat } => {
    if (!FORMATS.includes(format)) throw new TypeError("Unsupported frame source or pixel format");
    const bytes = toBytes(data);
    const size = frameSize(width, height, format);
    if (bytes.length !== size) throw new RangeError(`A ${width}x${height} ${format} frame has ${size} bytes, not ${bytes.length}`);
    return { bytes, format };
  };

  /** What the backend "webgpu" can capture by itself. */
  const toPicture = (source: FrameSource): Picture => {
    if (isVideoFrame(source)) {
      checkSize("VideoFrame", source.displayWidth, source.displayHeight);
      return source;
    }
    if (isCanvas(source) || isBitmap(source)) {
      checkSize(isCanvas(source) ? "canvas" : "ImageBitmap", source.width, source.height);
      return source;
    }
    if (!isImageData(source)) return readRaw(source as RawFrame);
    checkSize("ImageData", source.width, source.height);
    return { bytes: toBytes(source.data), format: "rgba" };
  };

  /** Captures the source as it is now, as something that can be transferred. */
  const capture = (source: FrameSource): Captured | Promise<Captured> => {
    const canvas = isCanvas(source);
    if (canvas || isBitmap(source)) {
      checkSize(canvas ? "canvas" : "ImageBitmap", source.width, source.height);
      const captured = canvas && canvases?.capture(source);
      if (captured) return captured;
      // A VideoFrame is only a reference to the pixels, so the worker does the slow part: reading
      // them back from the GPU. Discarding alpha blends a canvas with black, but not an ImageBitmap.
      if (typeof VideoFrame !== "undefined") {
        return canvas && !IS_WEBKIT ? new VideoFrame(source, { timestamp: 0, alpha: "discard" }) : flatten(source, width, height);
      }
      const pixels = canvas ? grabCanvas(source, width, height) : readPixels(source, width, height);
      return { data: pixels.buffer as ArrayBuffer, format: "rgba" };
    }
    if (isVideoFrame(source)) {
      checkSize("VideoFrame", source.displayWidth, source.displayHeight);
      return source.format?.includes("A") ? flatten(source, width, height) : source.clone();
    }
    if (isImageData(source)) {
      checkSize("ImageData", source.width, source.height);
      return { data: copyPixels(source.data), format: "rgba", reuse: true };
    }

    const { transfer } = source as RawFrame;
    const { bytes, format } = readRaw(source as RawFrame);
    const whole = bytes.buffer instanceof ArrayBuffer && bytes.buffer.byteLength === bytes.length;
    // The caller's own buffer must not enter the pool: nothing would take it out again.
    return transfer && whole ? { data: bytes.buffer as ArrayBuffer, format } : { data: copyPixels(bytes), format, reuse: true };
  };

  return {
    get frameRate() { return settings.frameRate; },
    set frameRate(value) { settings.frameRate = value; },
    get kbps() { return settings.kbps; },
    set kbps(value) { settings.kbps = value; },
    get speed() { return settings.speed; },
    set speed(value) { settings.speed = value; },
    get quantizationParameter() { return settings.quantizationParameter; },
    set quantizationParameter(value) { settings.quantizationParameter = value; },
    get workers() { return count; },
    get backend() { return backend; },

    async addFrame(source, frameOptions) {
      ensureOpen();
      checkDuration(frameOptions?.duration);
      checkRate(settings);
      const rate: Rate = {
        speed: settings.speed,
        quantizationParameter: settings.quantizationParameter,
        kbps: settings.kbps,
        frameRate: settings.frameRate,
      };
      const note = { duration: frameOptions?.duration, sounds: settings.onData ? soundsSent : 0 };
      if (shaders) {
        shaders.add(toPicture(source), rate);
        ++added;
        notes.push(note);
        return wait(() => added - written <= maxQueued);
      }
      const captured = capture(source);
      const isPending = captured instanceof Promise;
      ++added;
      try {
        const passed = inOrder(isPending ? captured : gpu.convert(captured, isCanvas(source)), result => {
          if (failure) return "close" in result ? result.close() : undefined;
          const group = groupOfPictures ? Math.floor(sent / groupOfPictures) : 0;
          const isFirst = groupOfPictures ? sent % groupOfPictures === 0 : sent === 0;
          try {
            threads[group % count].postMessage(
              { type: "frame", index: sent, group: isFirst ? group : undefined, rate, source: result },
              ["data" in result ? result.data : result],
            );
          } catch (error) {
            if ("close" in result) result.close();
            throw error;
          }
          ++sent;
          notes.push(note);
          wake();
        });
        // Until then, the canvas must not lose its context. The caller can only know from this.
        if (isPending) await passed;
        else passed?.catch(fail);
      } catch (error) {
        --added;
        wake();
        // An ImageBitmap of a canvas shows only now that it is tainted.
        const isTainted = isPending && (error as Error).name === "DataCloneError";
        throw failure ?? (isTainted ? new DOMException("The canvas contains an image of another origin", "SecurityError") : error);
      }
      // A browser may hold frames back until the end, so do not wait for those it has accepted.
      await wait(() => (backend === "webcodecs" || added - written <= maxQueued) && added - taken <= Math.min(maxUnread, maxQueued) && gpu.hasRoom(added - taken));
    },

    addAudioTrack(track) {
      ensureOpen();
      container!.addAudioTrack(track);
    },
    addAudioChunk(chunk, duration) {
      ensureOpen();
      container!.addAudioChunk(chunk, duration);
    },

    async addAudio(source) {
      ensureOpen();
      const sound = readSound(source);
      const track = container!.useSoundTrack(sound);
      if (!soundThread) {
        soundThread = spawn<Request, Response>(options.worker, receive, fail);
        soundThread.postMessage({ type: "openSounds", module, track }, []);
      }
      const planes = sound.planes.map(plane => plane.slice());
      ++soundsSent;
      unheard += planes.reduce((size, plane) => size + plane.length, 0); // Before they are gone
      soundThread.postMessage({ type: "sound", sound: { ...sound, planes } }, planes.map(({ buffer }) => buffer));
      await wait(() => unheard <= MAX_UNHEARD_BYTES);
    },

    async finalize() {
      ensureOpen();
      checkRate(settings);
      const video = container!; // Still there if delete() is called while this waits.
      finished = true;
      if (soundThread) {
        soundThread.postMessage({ type: "finishSounds" }, []);
        ++soundsSent;
      }
      if (backend === "webcodecs") {
        await last; // Some frames may still be on their way to the worker.
        threads[0].postMessage({ type: "finish" }, []);
      }
      await wait(() => written === added && soundsDone === soundsSent);
      stop();
      checkRate(settings);
      container = undefined;
      return video.finish();
    },

    delete() {
      finished = true;
      fail(new Error("The encoder was deleted"));
    },
  };
};
