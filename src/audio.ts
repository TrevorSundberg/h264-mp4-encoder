// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Raw audio of any kind for the encoder in native/hme_audio.c.
import { outOfMemory, toBytes, type Native } from "./native.js";
import type { AudioSource, AudioTrack, SampleFormat } from "./types.js";

/** Raw audio whose kind is settled. */
export interface Sound {
  /** One array for each channel, or a single one in which the channels alternate. */
  planes: Uint8Array[];
  /** An index of KINDS. */
  kind: number;
  isBigEndian: boolean;
  sampleRate: number;
  numberOfChannels: number;
  /** Samples per channel. */
  length: number;
  /** The channel mask of a WAV file, or 0 for the usual order. */
  speakers: number;
}

/** A track that this library encodes. */
export type SoundTrack = Pick<Required<AudioTrack>, "codec" | "sampleRate" | "numberOfChannels" | "bitrate">;

/** What the header of a file has to say about it. */
export interface SoundHeader {
  config: Uint8Array;
  sampleRate: number;
  numberOfChannels: number;
  /** Samples by which the decoded sound is late. */
  delay: number;
}

/** `duration` is in seconds. */
export type PacketSink = (data: Uint8Array<ArrayBuffer>, duration: number) => void;

export interface SoundEncoder {
  add(sound: Sound): void;
  /** Encodes what is left. */
  finish(): void;
  destroy(): void;
}

/** In the order of native/hme.h, with the bytes of a sample. */
const KINDS: readonly (readonly [name: string, bytes: number])[] = [
  ["u8", 1], ["s8", 1], ["s16", 2], ["s24", 3], ["s32", 4], ["f32", 4], ["f64", 8], ["alaw", 1], ["ulaw", 1],
];
const MAX_CHANNELS = 8;
/** Samples per channel that go into linear memory at once. */
const PIECE = 16384;

/** The formats that typed arrays stand for. Uint8Array is not among them, as it is used for bytes of any kind. */
const ARRAY_FORMATS: Partial<Record<string, SampleFormat>> = {
  Int8Array: "s8", Int16Array: "s16", Int32Array: "s32", Float32Array: "f32", Float64Array: "f64",
};

const checkRange = (name: string, value: unknown, low: number, high: number): void => {
  if (!(typeof value === "number" && value >= low && value <= high)) throw new RangeError(`${name} must be from ${low} to ${high}, not ${String(value)}`);
};

const checkSound = (sampleRate: unknown, numberOfChannels: unknown): void => {
  checkRange("sampleRate", sampleRate, 1000, 1000000);
  checkRange("numberOfChannels", numberOfChannels, 1, MAX_CHANNELS);
  if (!Number.isInteger(numberOfChannels)) throw new RangeError(`numberOfChannels must be an integer, not ${String(numberOfChannels)}`);
};

/** Settles the kind of raw samples. `arrays` has one for each channel if there is more than one. */
const describe = (arrays: Uint8Array[], format: string, sampleRate: number, numberOfChannels: number): Sound => {
  const [, name, end, planar] = /^(.+?)(be)?(-planar)?$/.exec(format) ?? [];
  const kind = KINDS.findIndex(([known]) => known === name);
  if (kind < 0 || (end && KINDS[kind][1] === 1)) throw new RangeError(`Unknown audio format: ${format}`);
  checkSound(sampleRate, numberOfChannels);
  let planes = arrays;
  if (planar && arrays.length === 1) {
    const size = arrays[0].length / numberOfChannels;
    planes = Array.from({ length: numberOfChannels }, (_, i) => arrays[0].subarray(i * size, (i + 1) * size));
  }
  const width = KINDS[kind][1] * (numberOfChannels / planes.length);
  const length = planes[0].length / width;
  if (!Number.isInteger(length) || planes.some(plane => plane.length !== planes[0].length)) {
    const size = planes.reduce((sum, plane) => sum + plane.length, 0);
    throw new RangeError(`${size} bytes are not a whole number of ${format} samples for ${numberOfChannels} channels`);
  }
  return { planes, kind, isBigEndian: !!end, sampleRate: Math.round(sampleRate), numberOfChannels, length, speakers: 0 };
};

/** Unlike `toBytes`, this does not take a Blob or a list of numbers for a sound without samples. */
const samplesOf = (data: ArrayBufferLike | ArrayBufferView): Uint8Array => {
  if (!ArrayBuffer.isView(data) && !/ArrayBuffer]$/.test(Object.prototype.toString.call(data))) throw new TypeError("Audio data must be a typed array or an ArrayBuffer");
  return toBytes(data);
};

/** Finds the samples in a WAV file. */
const readWav = (file: Uint8Array): Sound => {
  const view = new DataView(file.buffer, file.byteOffset, file.length);
  const name = (at: number): string => String.fromCharCode(...file.subarray(at, at + 4));
  if (!/^(RIFF|RF64|BW64)$/.test(name(0)) || name(8) !== "WAVE") throw new Error("This is not a WAV file");
  let format: string | undefined;
  let sampleRate = 0;
  let numberOfChannels = 0;
  let blockSize = 0;
  let speakers = 0;
  /** The size of files with more than 4 GB. */
  let longSize = Infinity;
  /** Without samples, the size is 0, but also in a file that was never completed. */
  const isComplete = view.getUint32(4, true) + 8 === file.length;
  for (let at = 12; at + 8 <= file.length; ) {
    const size = view.getUint32(at + 4, true);
    const start = at + 8;
    if (name(at) === "ds64" && start + 16 <= file.length) {
      longSize = view.getUint32(start + 8, true) + view.getUint32(start + 12, true) * 2 ** 32 || Infinity;
    } else if (name(at) === "fmt " && size >= 16 && start + size <= file.length) {
      const isExtended = view.getUint16(start, true) === 0xfffe && size >= 26;
      const tag = view.getUint16(isExtended ? start + 24 : start, true);
      numberOfChannels = view.getUint16(start + 2, true);
      sampleRate = view.getUint32(start + 4, true);
      blockSize = view.getUint16(start + 12, true);
      speakers = isExtended ? view.getUint32(start + 20, true) : 0;
      const bytes = blockSize / numberOfChannels;
      format = ({ 1: ["", "u8", "s16", "s24", "s32"][bytes], 3: bytes === 8 ? "f64" : bytes === 4 ? "f32" : "", 6: "alaw", 7: "ulaw" } as Record<number, string>)[tag];
      if (!format) throw new Error(`Unsupported WAV file: format ${tag} with ${bytes * 8} bits`);
    } else if (name(at) === "data" && format) {
      const stated = size === 0xffffffff ? longSize : size || (isComplete ? 0 : Infinity);
      const available = Math.min(stated, file.length - start);
      return { ...describe([file.subarray(start, start + available - (available % blockSize))], format, sampleRate, numberOfChannels), speakers };
    }
    at = start + size + (size % 2);
  }
  throw new Error("The WAV file has no samples");
};

/** Brings anything that `addAudio` accepts into one form, without copying where that can be avoided. */
export const readSound = (source: AudioSource): Sound => {
  if ("getChannelData" in source) {
    const { numberOfChannels, sampleRate } = source;
    return describe(Array.from({ length: numberOfChannels }, (_, i) => toBytes(source.getChannelData(i))), "f32-planar", sampleRate, numberOfChannels);
  }
  if ("copyTo" in source) {
    const { format, numberOfChannels, sampleRate } = source;
    if (!format) throw new Error("The AudioData is closed, or its format is unknown");
    const planes = Array.from({ length: format.endsWith("-planar") ? numberOfChannels : 1 }, (_, planeIndex) => {
      const plane = new Uint8Array(source.allocationSize({ planeIndex }));
      source.copyTo(plane, { planeIndex });
      return plane;
    });
    return describe(planes, format, sampleRate, numberOfChannels);
  }
  const { data, format } = source;
  if (format === "wav") return readWav(samplesOf(data));
  const isList = Array.isArray(data);
  const arrays = (isList ? data : [data]) as readonly (ArrayBufferLike | ArrayBufferView)[];
  const known = format ?? ARRAY_FORMATS[Object.prototype.toString.call(arrays[0]).slice(8, -1)];
  if (!known) throw new Error(arrays.length ? "The audio data needs a format, such as \"s16\"" : "The audio data has no channels");
  const channels = source.numberOfChannels ?? (isList ? arrays.length : undefined);
  if (isList && channels !== arrays.length) throw new RangeError(`There are ${arrays.length} arrays for ${String(channels)} channels`);
  return describe(arrays.map(samplesOf), known, source.sampleRate, channels!);
};

/** Fills in the bitrate: enough to be hard to tell from the original, and less if that has a low rate. */
export const completeTrack = ({ codec, sampleRate, numberOfChannels, bitrate }: AudioTrack): SoundTrack => {
  checkSound(sampleRate, numberOfChannels);
  if (bitrate !== undefined) checkRange("bitrate", bitrate, 1, 1e8);
  return {
    codec, numberOfChannels, sampleRate: Math.round(sampleRate),
    bitrate: Math.round(bitrate ?? numberOfChannels * Math.min(codec === "aac" ? 64000 : 48000, 1.5 * sampleRate)),
  };
};

const create = (native: Native, { codec, sampleRate, numberOfChannels, bitrate }: SoundTrack): number => {
  const audio = native.hme_audio_create(codec === "aac" ? 0 : 1, sampleRate, numberOfChannels, bitrate);
  if (!audio) throw outOfMemory();
  return audio;
};

/** What the encoder will make of the track. The header of a file may be needed before any sound. */
export const headerOf = (native: Native, track: SoundTrack): SoundHeader => {
  const audio = create(native, track);
  const header = {
    config: native.view(native.hme_audio_config(audio), native.hme_audio_config_size(audio)).slice(),
    sampleRate: native.hme_audio_rate(audio),
    numberOfChannels: native.hme_audio_channels(audio),
    delay: native.hme_audio_delay(audio),
  };
  native.hme_audio_destroy(audio);
  return header;
};

export const createSoundEncoder = (native: Native, track: SoundTrack, sink: PacketSink): SoundEncoder => {
  const audio = create(native, track);
  const rate = native.hme_audio_rate(audio);
  const check = (result: number): number => {
    if (result < 0) throw result === -2 ? outOfMemory() : new Error("The audio encoder failed");
    return result;
  };
  const encode = (): void => {
    for (let size; (size = check(native.hme_audio_encode(audio))); ) {
      sink(native.view(native.hme_audio_output(audio), size).slice(), native.hme_audio_duration(audio) / rate);
    }
  };
  return {
    add({ planes, kind, isBigEndian, sampleRate, numberOfChannels, length, speakers }) {
      check(native.hme_audio_source(audio, sampleRate, numberOfChannels, speakers));
      const width = KINDS[kind][1] * (numberOfChannels / planes.length);
      const input = native.hme_alloc(Math.min(PIECE, length) * width * planes.length);
      if (!input) throw outOfMemory();
      try {
        for (let at = 0; at < length; at += PIECE) {
          const count = Math.min(PIECE, length - at);
          planes.forEach((plane, i) => native.view(input + i * count * width, count * width).set(plane.subarray(at * width, (at + count) * width)));
          check(native.hme_audio_add(audio, input, count, kind, +(planes.length > 1), +isBigEndian));
          encode();
        }
      } finally {
        native.hme_free(input);
      }
    },
    finish() {
      check(native.hme_audio_finish(audio));
      encode();
    },
    destroy: () => native.hme_audio_destroy(audio),
  };
};
