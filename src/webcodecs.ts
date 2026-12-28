// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Encodes with the browser's own H.264 encoder (WebCodecs), inside our worker. What browsers
// claim cannot be relied on, so this checks what comes out. Seen in Chrome 159 and Firefox 162:
//  - RGB becomes BT.601, or full range, without the stream saying so. We only pass labeled I420.
//  - Hardware encoders in Chromium stop forever, without an error, if anything follows a flush,
//    and configure() flushes. So an encoder is flushed once, at its end, and never reconfigured.
//  - Firefox reorders frames in the High profile, unless it is asked for temporal layers.
//  - Firefox accepts the quantizer mode and then ignores the quantizer.
//  - Firefox holds back 16 frames until the flush, so waiting for output may take forever.
//  - Firefox ignores the layout of a VideoFrame's planes, which shears the picture.
//  - With temporal layers, Firefox delays a key frame until the next multiple of 4 frames.
import { keepSlices, labelSps, readDescription, type ParameterSets } from "./avc.js";
import type { Rate } from "./frames.js";
import type { BrowserChoice, ProbeResult, WorkerSettings } from "./protocol.js";
import { evenSize, MAX_KBPS } from "./settings.js";

/** One frame in linear memory, as hme_encoder_store lays it out. */
export interface StoredFrame {
  index: number;
  /** Set on the first frame of a group. */
  group?: number;
  rate: Rate;
  stored: number;
}

export interface BrowserPacket {
  index: number;
  data: Uint8Array<ArrayBuffer>;
  isKey: boolean;
  sets?: ParameterSets;
}

export interface BrowserEncoder {
  /** Resolves when there is room for another frame. False if the frame was not taken, after a failure. */
  add(frame: StoredFrame): Promise<boolean>;
  /** Resolves when everything was put out, or after a failure. */
  finish(): Promise<void>;
}

/** Seconds without any progress after which the encoder counts as stuck. */
const PATIENCE = 10;
/** Frames submitted to the encoder that it has not begun to encode. */
const MAX_WAITING = 4;
const MAX_HELD_BYTES = 512 * 1024 * 1024;
/** Milliseconds after which no further encoder is tried. */
const MAX_SEARCH = 15000;

/** Level number, macroblocks per second, macroblocks per frame, and kbps in the High profile. */
const LEVELS = [
  [30, 40500, 1620, 12500], [31, 108000, 3600, 17500], [32, 216000, 5120, 25000], [40, 245760, 8192, 25000], [41, 245760, 8192, 62500],
  [42, 522240, 8704, 62500], [50, 589824, 22080, 168750], [51, 983040, 36864, 300000], [52, 2073600, 36864, 300000], [60, 4177920, 139264, 300000],
  [61, 8355840, 139264, 600000], [62, 16711680, 139264, 1000000],
];

const levelFor = (width: number, height: number, frameRate: number, kbps: number): number => {
  const [columns, rows] = [Math.ceil(width / 16), Math.ceil(height / 16)];
  const fits = ([, perSecond, perFrame, most]: number[]) =>
    columns * rows <= perFrame && Math.max(columns, rows) ** 2 <= perFrame * 8 && columns * rows * frameRate <= perSecond && kbps <= most;
  return (LEVELS.find(fits) ?? LEVELS.at(-1)!)[0];
};

/**
 * About the bitrate at which `quantizationParameter` ends up, for encoders without constant
 * quality. It doubles every 6 steps, as the quantizer does, and small videos need more per pixel.
 */
const estimateKbps = ({ width, height }: WorkerSettings, { frameRate, quantizationParameter }: Rate): number => {
  const pixels = width * height;
  return Math.max(20, (pixels * frameRate * 0.045 * (2073600 / pixels) ** 0.25 * 2 ** ((33 - quantizationParameter) / 6)) / 1000);
};

const configFor = (choice: BrowserChoice, settings: WorkerSettings, rate: Rate): VideoEncoderConfig => {
  const { width, height } = settings;
  const { profile, quantizer, ...rest } = choice;
  const isConstantQuality = quantizer && !rate.kbps;
  const kbps = Math.min(MAX_KBPS, rate.kbps || Math.round(estimateKbps(settings, rate)));
  return {
    ...rest,
    codec: `avc1.${profile}${levelFor(width, height, rate.frameRate, isConstantQuality ? 0 : kbps).toString(16).toUpperCase()}`,
    width,
    height,
    framerate: rate.frameRate,
    avc: { format: "avc" },
    // Constant is closer to the target on hardware, but Firefox is further from it with layers.
    ...(isConstantQuality ? { bitrateMode: "quantizer" } : { bitrate: kbps * 1000, bitrateMode: choice.scalabilityMode ? "variable" : "constant" }),
  };
};

const labelOf = (settings: WorkerSettings): VideoColorSpaceInit => ({
  matrix: settings.colorSpace === "bt601" ? "smpte170m" : "bt709",
  primaries: "bt709",
  transfer: "iec61966-2-1",
  fullRange: false,
});

/** Waits for conditions, and gives up when nothing has happened for too long. */
const createWaiter = (onStuck: () => void) => {
  let check: (() => void) | undefined;
  let idle = 0;
  return {
    progress() {
      idle = 0;
      check?.();
    },
    until: (condition: () => boolean): Promise<void> =>
      new Promise(resolve => {
        idle = 0;
        // Counts steps instead of reading a clock, which would go on while the computer sleeps.
        const timer = setInterval(() => (++idle > PATIENCE ? onStuck() : check?.()), 1000);
        check = () => {
          if (!condition()) return;
          clearInterval(timer);
          check = undefined;
          resolve();
        };
        check();
      }),
  };
};

/** Turns the chunks of one VideoEncoder into packets, and throws if one is not as it should be. */
const createReader = (settings: WorkerSettings) => {
  let sets: ParameterSets | undefined;
  return (chunk: EncodedVideoChunk, metadata?: EncodedVideoChunkMetadata): Omit<BrowserPacket, "index"> => {
    const { description, colorSpace } = metadata?.decoderConfig ?? {};
    if (description) {
      if (colorSpace?.fullRange) throw new Error("The browser's encoder changed the range of the colors");
      const { sps, pps } = readDescription(ArrayBuffer.isView(description) ? new Uint8Array(description.buffer, description.byteOffset, description.byteLength) : new Uint8Array(description));
      sets = { sps: labelSps(sps, settings.width, settings.height, settings.colorSpace), pps };
    }
    const unit = new Uint8Array(chunk.byteLength);
    chunk.copyTo(unit);
    const { data, isKey } = keepSlices(unit);
    if (!sets) throw new Error("The browser's encoder returned no description");
    return { data, isKey, sets: isKey ? sets : undefined };
  };
};

export const createBrowserEncoder = (
  choice: BrowserChoice,
  sourceSettings: WorkerSettings,
  /** The memory of a stored frame. */
  view: (stored: number, size: number) => Uint8Array,
  free: (stored: number) => void,
  onPacket: (packet: BrowserPacket) => void,
  /** Gets all frames that were not put out, in order, if `keep` is set. */
  onFailure: (error: Error, unfinished: StoredFrame[]) => void,
  /** Keep every frame until it was put out, so that another encoder can take over. */
  keep: boolean,
): BrowserEncoder => {
  const settings = evenSize(sourceSettings); // As stored frames are
  const { width, height, groupOfPictures } = settings;
  const stride = Math.ceil(width / 16) * 16;
  const pixels = stride * height;
  const maxHeld = Math.max(32, Math.floor(MAX_HELD_BYTES / (pixels * 1.5)));
  const colorSpace = labelOf(settings);

  /** The frame without the padding that rows have in memory. */
  const pack = (stored: number): Uint8Array<ArrayBuffer> => {
    const padded = view(stored, pixels * 1.5) as Uint8Array<ArrayBuffer>;
    if (stride === width) return padded;
    const packed = new Uint8Array(width * height * 1.5);
    let [from, to] = [0, 0];
    for (let row = 0; row < height * 2; ++row) {
      const [size, step] = row < height ? [width, stride] : [width / 2, stride / 2];
      packed.set(padded.subarray(from, from + size), to);
      from += step;
      to += size;
    }
    return packed;
  };

  let encoder: VideoEncoder | undefined;
  let usesQuantizer = false;
  /** What the encoder was configured for; it cannot change. */
  let target = "";
  let time = 0;
  let failed = false;
  const held: (StoredFrame & { time: number; duration: number })[] = [];

  const close = () => {
    if (encoder && encoder.state !== "closed") encoder.close();
    encoder = undefined;
  };
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    close();
    onFailure(error instanceof Error ? error : new Error(String(error)), held.splice(0));
    waiter.progress();
  };
  const waiter = createWaiter(() => fail(new Error("The browser's encoder stopped responding")));

  const open = (rate: Rate) => {
    const read = createReader(settings);
    const config = configFor(choice, settings, rate);
    const own = new VideoEncoder({
      output(chunk, metadata) {
        if (failed || encoder !== own) return;
        try {
          const frame = held[0];
          // The file stores no order of its own, so frames must come as they were added.
          if (!frame || Math.abs(chunk.timestamp - frame.time) * 2 >= frame.duration) throw new Error("The browser's encoder reordered or dropped frames");
          const packet = read(chunk, metadata);
          held.shift();
          if (keep) free(frame.stored);
          onPacket({ index: frame.index, ...packet });
          waiter.progress();
        } catch (error) {
          fail(error);
        }
      },
      error: fail,
    });
    encoder = own;
    own.ondequeue = waiter.progress;
    own.configure(config);
    usesQuantizer = config.bitrateMode === "quantizer";
  };

  const finish = async () => {
    if (!encoder || failed) return;
    let flushed = false;
    encoder.flush().then(() => { flushed = true; waiter.progress(); }, fail);
    await waiter.until(() => failed || flushed);
    if (!failed && held.length) fail(new Error("The browser's encoder dropped frames"));
    close();
  };

  return {
    finish,
    async add(frame) {
      try {
        const { rate, group, stored } = frame;
        if (keep && !rate.kbps && !choice.quantizer) throw new Error("The browser's encoder cannot hold the quality constant");
        const next = choice.quantizer && !rate.kbps ? "quantizer" : `${rate.kbps || `quality ${rate.quantizationParameter}`} at ${rate.frameRate}`;
        let isKey = group !== undefined;
        // A new target needs a new encoder and so a key frame. Unless there will be none, wait for it.
        if (!encoder || (next !== target && (isKey || !groupOfPictures))) {
          await finish();
          if (failed) return false;
          open(rate);
          target = next;
          isKey = true;
        }
        const duration = Math.max(1, Math.round(1e6 / rate.frameRate));
        const image = new VideoFrame(pack(stored), { format: "I420", codedWidth: width, codedHeight: height, timestamp: time, duration, colorSpace });
        held.push({ ...frame, time, duration });
        time += duration;
        encoder!.encode(image, { keyFrame: isKey, ...(usesQuantizer && { avc: { quantizer: rate.quantizationParameter } }) });
        image.close();
        if (!keep) free(stored);
        await waiter.until(() => failed || (encoder!.encodeQueueSize <= MAX_WAITING && held.length < maxHeld));
        return true;
      } catch (error) {
        const taken = held.at(-1)?.index === frame.index;
        fail(error);
        return taken;
      }
    },
  };
};

/** Frames with some detail and motion, for measuring. */
export const createTestFrames = (width: number, height: number): ((index: number) => Uint8Array<ArrayBuffer>) => {
  const pixels = width * height;
  const texture = new Uint8Array(pixels + 4096);
  // Soft waves with a little noise. The period of the noise is prime, so it never lines up with rows.
  const noise = Uint8Array.from({ length: 4093 }, (_, i) => (Math.imul(i + 1, 2654435761) >>> 28));
  for (let at = 0; at < texture.length; at += noise.length) texture.set(noise.subarray(0, texture.length - at), at);
  for (let y = 0, at = 0; at < texture.length; ++y) {
    for (let x = 0; x < width && at < texture.length; ++x, ++at) texture[at] += 90 + (((x >> 3) * (y >> 3)) & 63);
  }
  return index => {
    const frame = new Uint8Array(pixels * 1.5).fill(128, pixels);
    frame.set(texture.subarray((index * 6) % 4096, ((index * 6) % 4096) + pixels));
    return frame;
  };
};

/** In the order of preference. */
const VARIANTS: Pick<BrowserChoice, "profile" | "scalabilityMode" | "latencyMode">[] = [
  { profile: "6400", latencyMode: "quality" }, // High
  { profile: "6400", latencyMode: "realtime", scalabilityMode: "L1T2" }, // Two temporal layers exclude reordering.
  { profile: "42E0", latencyMode: "quality" }, // Constrained Baseline, which has no reordering.
];

/** Larger videos are measured at a part of their size. The time is in proportion, but starting takes a second in 4K. */
const MAX_TIMED_PIXELS = 1280 * 736;

export const timedSize = (settings: WorkerSettings): { width: number; height: number } => {
  let { width, height } = evenSize(settings);
  while (width * height > MAX_TIMED_PIXELS) [width, height] = [width, height].map(side => Math.ceil(side / 4) * 2);
  return { width, height };
};

/** Encodes a few frames, checks them, and returns the milliseconds that each takes. */
const tryChoice = async (choice: BrowserChoice, settings: WorkerSettings, isTimed: boolean, isLate: () => boolean): Promise<number | undefined> => {
  if (choice.scalabilityMode && settings.groupOfPictures % 4) return undefined;
  if (!(await VideoEncoder.isConfigSupported(configFor(choice, settings, settings))).supported || isLate()) return undefined;
  const { width, height } = isTimed ? timedSize(settings) : settings;
  const small = { ...settings, width, height };
  const config = configFor(choice, small, small);
  const testFrame = createTestFrames(width, height);
  const read = createReader(small);
  const packets: Omit<BrowserPacket, "index">[] = [];
  let failed = false;
  let added = 0;
  const fail = () => {
    failed = true;
    waiter.progress();
  };
  const waiter = createWaiter(fail);
  const encoder = new VideoEncoder({
    output(chunk, metadata) {
      try {
        failed ||= chunk.timestamp !== packets.length * 1000; // Timestamps count the frames.
        packets.push(read(chunk, metadata));
        waiter.progress();
      } catch {
        fail();
      }
    },
    error: fail,
  });
  const isHardware = choice.hardwareAcceleration === "prefer-hardware";
  const isQuantized = config.bitrateMode === "quantizer";
  /** Adds frames and returns how long they take. Only the end may flush hardware; others may hold frames back until a flush. */
  const encode = async (count: number, isEnd: boolean): Promise<number> => {
    const start = performance.now();
    for (; count > 0; --count, ++added) {
      const image = new VideoFrame(testFrame(added), { format: "I420", codedWidth: width, codedHeight: height, timestamp: added * 1000, duration: 1000, colorSpace: labelOf(settings) });
      encoder.encode(image, { keyFrame: added % 4 === 0, ...(isQuantized && { avc: { quantizer: added ? 20 : 40 } }) });
      image.close();
    }
    let isFlushed = true;
    if (isEnd || !isHardware) {
      isFlushed = false;
      encoder.flush().then(() => { isFlushed = true; waiter.progress(); }, fail);
    }
    await waiter.until(() => failed || isLate() || (isFlushed && packets.length === added));
    return performance.now() - start;
  };
  try {
    encoder.configure(config);
    let milliseconds = 0;
    if (isTimed) {
      await encode(1, false); // Starting takes far longer than a frame, so it does not count.
      const few = await encode(4, isHardware);
      milliseconds = few / 4;
      if (!isHardware && !failed && !isLate()) {
        // Part of the time is for the flush and does not grow with the number of frames.
        const more = await encode(10, true);
        milliseconds = Math.max((more - few) / 6, more / 20);
      }
    } else {
      await encode(5, true);
    }
    const isGood = !failed && !isLate() && packets.length === added && packets[0].isKey && packets[4].isKey;
    // An encoder that ignores the quantizer makes key frames of the same size.
    if (isGood && !(isQuantized && packets[4].data.length < packets[0].data.length * 1.5)) return (milliseconds * settings.width * settings.height) / (width * height);
  } catch {
    // Not usable.
  } finally {
    if (encoder.state !== "closed") encoder.close();
  }
  return undefined;
};

/**
 * Finds an encoder that works at this size. With `budget`, in milliseconds, it finds the fastest
 * one that can keep the settings; without, the first in the order of preference.
 */
export const findBrowserEncoder = async (sourceSettings: WorkerSettings, budget?: number): Promise<ProbeResult> => {
  const settings = evenSize(sourceSettings);
  const deadline = performance.now() + (budget ?? MAX_SEARCH);
  const isLate = () => performance.now() >= deadline;
  const result: ProbeResult = { milliseconds: Infinity, isLate: false };
  const search = async (hardwareAcceleration: BrowserChoice["hardwareAcceleration"], quantizer: boolean) => {
    for (const variant of VARIANTS) {
      if (isLate()) return;
      const choice = { ...variant, hardwareAcceleration, quantizer };
      const milliseconds = await tryChoice(choice, settings, budget !== undefined, isLate).catch(() => undefined);
      if (milliseconds === undefined) continue;
      if (milliseconds < result.milliseconds) Object.assign(result, { choice, milliseconds });
      return;
    }
  };
  if (typeof VideoEncoder === "undefined") return result;
  if (budget === undefined) {
    // Constant quality needs an encoder that has it. If the caller insists on WebCodecs and there
    // is none, a bitrate must do.
    for (const quantizer of settings.kbps ? [false] : [true, false]) {
      for (const kind of ["prefer-hardware", "prefer-software"] as const) {
        await search(kind, quantizer);
        if (result.choice) return result;
      }
    }
    return result;
  }
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<void>(resolve => { timer = setTimeout(resolve, budget); });
  // Side by side, as starting takes longest, and hardware mostly waits then.
  const all = Promise.all([search("prefer-hardware", !settings.kbps), search("prefer-software", !settings.kbps)]);
  await Promise.race([all, expired]);
  clearTimeout(timer!);
  return { ...result, isLate: isLate() };
};
