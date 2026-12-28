// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// The worker script. It takes frames in as soon as they arrive, so that their large buffers can
// be reused, and encodes them while no message is waiting.
import { createSoundEncoder, type SoundEncoder } from "./audio.js";
import { readPixels } from "./canvas.js";
import { createConverters } from "./converters.js";
import { createFrameEncoder, type FrameEncoder } from "./frames.js";
import { instantiate, toBytes, type Native } from "./native.js";
import type { Captured, ConvertRequest, ConvertResponse, Request, Response, SoundPacket, WorkerSettings } from "./protocol.js";
import type { ColorSpace, PixelFormat } from "./types.js";
import { createBrowserEncoder, createTestFrames, findBrowserEncoder, timedSize, type BrowserEncoder, type StoredFrame } from "./webcodecs.js";

interface Port {
  postMessage(message: Response | ConvertResponse, transfer?: Transferable[]): void;
}

/** The layouts that can be used as they are. Those with alpha are not among them. */
const VIDEO_FRAME_FORMATS: Partial<Record<string, PixelFormat>> = { RGBX: "rgba", BGRX: "bgra", I420: "i420", NV12: "nv12" };

/** WebCodecs' names for the two matrices a file can be labeled with. */
const MATRICES: Partial<Record<string, ColorSpace>> = { bt709: "bt709", smpte170m: "bt601", bt470bg: "bt601" };

/**
 * Milliseconds that one frame takes our encoder. Frames that fit into the cache would make several
 * workers look faster than they are, because real ones compete for the memory.
 */
const measure = async (module: WebAssembly.Module, settings: WorkerSettings): Promise<number> => {
  const { width, height } = timedSize(settings);
  const small = createFrameEncoder(await instantiate(module), { ...settings, width, height, kbps: 0, groupOfPictures: 0, onData: null });
  small.setRate({ ...settings, kbps: 0 });
  const testFrame = createTestFrames(width, height);
  // When each frame was done. Engines optimize the code while it runs, so only the second half
  // counts. It is timed as a whole, as clocks may be coarse: Firefox's has only whole milliseconds.
  // On a new page, Firefox needs longer than this, so ours seems slower there than it becomes.
  const times = [performance.now()];
  let half = 0;
  do {
    small.input("i420").set(testFrame(times.length));
    small.encode("i420");
    times.push(performance.now());
    half = times.length >> 1;
  } while (times.at(-1)! - times[half] < 30);
  const milliseconds = (times.at(-1)! - times[half]) / (times.length - 1 - half);
  return (milliseconds * settings.width * settings.height) / (width * height);
};

const run = (port: Port) => {
  let settings: WorkerSettings;
  let module: WebAssembly.Module;
  let native: Native;
  let frames: FrameEncoder;
  let browser: BrowserEncoder | undefined;
  let sounds: SoundEncoder;
  const queue: StoredFrame[] = [];

  // A message to ourselves runs after the ones already waiting, unlike a microtask, and without
  // the delay of a timer.
  const channel = new MessageChannel();
  let scheduled = false;
  const schedule = () => {
    if (!scheduled && queue.length) {
      scheduled = true;
      channel.port2.postMessage(0);
    }
  };

  const fail = (error: unknown) => port.postMessage({ type: "error", error: error instanceof Error ? error : new Error(String(error)) });

  channel.port1.onmessage = () => {
    scheduled = false;
    try {
      const { index, group, rate, stored } = queue.shift()!;
      if (group !== undefined) frames.beginGroup(group);
      frames.setRate(rate);
      const { data, isKey } = frames.encodeStored(stored);
      port.postMessage({ type: "packet", index, data, isKey, sets: isKey ? frames.parameterSets() : undefined }, [data.buffer]);
      schedule();
    } catch (error) {
      fail(error);
    }
  };

  let copyTime: number | undefined;
  /** Writes the frame into linear memory and returns its layout. */
  const take = async (captured: Captured): Promise<PixelFormat> => {
    copyTime = undefined;
    if ("data" in captured) {
      frames.input(captured.format).set(toBytes(captured.data));
      return captured.format;
    }
    const { width, height } = settings;
    let source = captured;
    if (typeof VideoFrame !== "undefined" && !(source instanceof VideoFrame)) {
      // Read back as it is, which is faster than drawing it.
      source = new VideoFrame(captured, { timestamp: 0, alpha: "discard" });
      captured.close();
    }
    try {
      if (typeof VideoFrame !== "undefined" && source instanceof VideoFrame) {
        const format = VIDEO_FRAME_FORMATS[source.format ?? ""];
        const isRgb = format === "rgba" || format === "bgra";
        // YUV can be used as it is only if it is already what the file will be labeled as.
        if (format && (isRgb || (MATRICES[source.colorSpace.matrix ?? ""] === settings.colorSpace && !source.colorSpace.fullRange))) {
          // copyTo ignores how the picture is to be cropped, scaled, turned or mirrored.
          const { visibleRect, rotation, flip } = source as VideoFrame & { rotation?: number; flip?: boolean };
          const input = frames.input(format);
          if (visibleRect?.width === width && visibleRect.height === height && !rotation && !flip && source.allocationSize() === input.length) {
            const start = performance.now();
            try {
              await source.copyTo(input);
              copyTime = performance.now() - start;
              return format;
            } catch {
              // WebKit on Linux cannot copy frames made of a canvas or an image. It can draw them.
            }
          }
        }
      }
      frames.input("rgba").set(readPixels(source, width, height));
      return "rgba";
    } finally {
      source.close();
    }
  };

  /** Continues with our encoder where the browser's has failed. The first frame begins a group. */
  const recover = (unfinished: StoredFrame[]) => {
    browser = undefined;
    const first = unfinished.at(0);
    if (first) first.group ??= settings.groupOfPictures ? Math.floor(first.index / settings.groupOfPictures) : 0;
    queue.push(...unfinished);
    port.postMessage({ type: "recovered" });
    schedule();
  };

  let soundPackets: SoundPacket[] = [];
  const answerSounds = (size: number) => {
    port.postMessage({ type: "sounds", packets: soundPackets, size }, soundPackets.map(({ data }) => data.buffer));
    soundPackets = [];
  };

  const convert = createConverters((message, transfer) => port.postMessage(message, transfer));

  // Reading a VideoFrame is asynchronous, so requests are chained to keep their order.
  let last = Promise.resolve();
  return (request: Request | ConvertRequest) => {
    if ("id" in request) return convert(request);
    last = last.then(async () => {
      switch (request.type) {
        case "start":
          ({ settings, module } = request);
          native = await instantiate(module);
          frames = createFrameEncoder(native, { ...settings, onData: null });
          return port.postMessage({ type: "ready" });
        case "measure":
          return port.postMessage({ type: "measured", milliseconds: await measure(module, settings) });
        case "probe":
          return port.postMessage({ type: "probed", result: await findBrowserEncoder({ ...settings, groupOfPictures: request.groupOfPictures }, request.budget) });
        case "browser":
          settings.groupOfPictures = request.groupOfPictures;
          frames.destroy();
          frames = createFrameEncoder(native, { ...settings, onData: null });
          browser = createBrowserEncoder(
            request.choice, settings, native.view, native.hme_free,
            packet => port.postMessage({ type: "packet", ...packet }, [packet.data.buffer]),
            (error, unfinished) => (request.recover ? recover(unfinished) : fail(error)),
            request.recover,
          );
          return;
        case "finish":
          return browser?.finish();
        case "openSounds":
          sounds = createSoundEncoder(await instantiate(request.module), request.track, (data, duration) => soundPackets.push({ data, duration }));
          return;
        case "sound":
          sounds.add(request.sound);
          return answerSounds(request.sound.planes.reduce((size, plane) => size + plane.length, 0));
        case "finishSounds":
          sounds.finish();
          return answerSounds(0);
      }
      const { index, group, rate, source } = request;
      const format = await take(source);
      const frame: StoredFrame = { index, group, rate, stored: frames.store(format) };
      // Not taken if the browser is not used, or if it failed before this frame.
      if (!(await browser?.add(frame))) queue.push(frame);
      const buffer = "data" in source && source.reuse ? source.data : undefined;
      port.postMessage({ type: "taken", buffer, copyTime }, buffer ? [buffer] : []);
      schedule();
    }).catch(fail);
  };
};

const nodePort = globalThis.process?.getBuiltinModule?.("node:worker_threads")?.parentPort;
if (nodePort) {
  nodePort.on("message", run(nodePort as unknown as Port));
} else {
  const receive = run(globalThis as unknown as Port);
  globalThis.onmessage = (event: MessageEvent<Request | ConvertRequest>) => receive(event.data);
}
