// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Collects encoded samples and turns them into an MP4. The media bytes stay in JavaScript;
// WebAssembly only builds the headers.
import { completeTrack, headerOf, type Sound, type SoundTrack } from "./audio.js";
import { joinBytes } from "./avc.js";
import { outOfMemory, toBytes, type Native } from "./native.js";
import { checkDuration, matrixOf } from "./settings.js";
import type { AudioInput, AudioTrack, VideoSettings } from "./types.js";

const VIDEO = 0;
const AUDIO = 1;
const AAC_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
/** Seconds of one track before switching to the other, so that players need not seek. */
const INTERLEAVE = 0.5;

interface Sample {
  data: Uint8Array;
  isKey: boolean;
  /** Undefined until the end for frames that follow `frameRate`. */
  duration: number | undefined;
}

export interface Container extends AudioInput {
  /** Must come before the first video sample, and before a key frame that needs other sets. */
  setVideo(sps: Uint8Array, pps: Uint8Array): void;
  addVideo(data: Uint8Array, isKey: boolean, duration: number | undefined): void;
  /** Makes the track one that this library encodes, and by default one like the first sound. */
  useSoundTrack(first: Sound): SoundTrack;
  /** A packet of that track. `duration` is in seconds. */
  addSound(data: Uint8Array, duration: number): void;
  /** Completes the file. The container is then of no further use. */
  finish(): Uint8Array;
  destroy(): void;
}

const describeAudio = (track: AudioTrack): Uint8Array => {
  if (track.description) return toBytes(track.description).slice();
  const { sampleRate, numberOfChannels: channels } = track;
  if (track.codec === "opus") {
    if (channels > 2) throw new Error("Opus with more than 2 channels needs a description, or a bitrate for addAudio");
    // "OpusHead", version 1, channels, 312 samples of pre-skip, input rate, no gain, mapping family 0
    const head = new Uint8Array([79, 112, 117, 115, 72, 101, 97, 100, 1, channels, 56, 1, 0, 0, 0, 0, 0, 0, 0]);
    new DataView(head.buffer).setUint32(12, sampleRate, true);
    return head;
  }
  const rate = AAC_RATES.indexOf(sampleRate);
  const layout = channels === 8 ? 7 : channels; // 7 stands for 7.1, and nothing for 7 channels.
  if (rate < 0 || channels === 7 || !(layout > 0 && layout < 8)) throw new Error(`AAC at ${sampleRate} Hz with ${channels} channels needs a description, or a bitrate for addAudio`);
  // AudioSpecificConfig: object type 2 (low complexity), rate index, channel layout
  return new Uint8Array([(2 << 3) | (rate >> 1), ((rate & 1) << 7) | (layout << 3)]);
};

/** Seconds of sound in an Opus packet, which says so in its first two bytes (RFC 6716, section 3.1), or else 20 ms. */
const opusDuration = ([first = 31 << 3, second = 0]: Uint8Array): number => {
  const kind = first >> 3;
  const frame = kind < 12 ? [10, 20, 40, 60][kind & 3] : kind < 16 ? [10, 20][kind & 1] : [2.5, 5, 10, 20][kind & 3];
  return (frame * [1, 2, 2, second & 63][first & 3]) / 1000 || 0.02;
};

/** Whether every packet has 1024 samples: low complexity, at the declared rate, and not the short variant. */
const isPlainAac = ([first, second]: Uint8Array, sampleRate: number): boolean =>
  ((first << 8) | second) >> 7 === ((2 << 4) | AAC_RATES.indexOf(sampleRate)) && !(second & 4);

/** `settings` is read live, so `frameRate` counts as it is when the headers are written. */
export const createContainer = (native: Native, settings: VideoSettings): Container => {
  const muxer = native.hme_muxer_create();
  if (!muxer) throw outOfMemory();

  let video: Sample[] = [];
  let audio: Sample[] = [];
  let audioTrack: AudioTrack | undefined;
  /** Seconds in a packet, given what a chunk says about itself. */
  let audioDuration: (data: Uint8Array, own: number | null | undefined) => number;
  /** Set if the header describes what our own encoder makes. */
  let soundTrack: SoundTrack | undefined;
  /** What was added so far. */
  let kind: "sounds" | "chunks" | undefined;
  let hasVideo = false;
  /** The parameter sets in use, as they are stored in samples. */
  let sets = new Uint8Array(0);
  let setsInSamples = false;
  let started = false;
  /** Seconds in the fragments so far. */
  let videoTime = 0;
  let audioTime = 0;

  const check = (result: number): number => {
    if (result < 0) throw result === -2 ? outOfMemory() : new Error("The video is too large, or its settings are not valid in an MP4");
    return result;
  };

  /** Runs `use` with the arrays copied into linear memory. */
  const withBytes = (arrays: Uint8Array[], use: (...pointers: number[]) => number): void => {
    const pointers = arrays.map(array => native.hme_alloc(array.length));
    try {
      if (pointers.includes(0)) throw outOfMemory();
      arrays.forEach((array, i) => native.view(pointers[i], array.length).set(array));
      check(use(...pointers));
    } finally {
      pointers.forEach(native.hme_free);
    }
  };

  const durationOf = (sample: Sample): number => sample.duration ?? 1 / settings.frameRate;

  const record = (track: number, sample: Sample): void => {
    check(native.hme_muxer_sample(muxer, track, sample.data.length, durationOf(sample), +sample.isKey));
  };

  /** The header `build` creates, followed by the media. */
  const assemble = (build: (muxer: number) => number, media: Uint8Array[]): Uint8Array => {
    const headerSize = check(build(muxer));
    const file = new Uint8Array(media.reduce((size, data) => size + data.length, headerSize));
    file.set(native.view(native.hme_muxer_output(muxer), headerSize));
    let at = headerSize;
    for (const data of media) {
      file.set(data, at);
      at += data.length;
    }
    return file;
  };

  /** The sound of a fragment ends with its pictures, except in the last one. */
  const flushFragment = (isLast: boolean): void => {
    if (!hasVideo || !(video.length || audio.length)) return;
    if (!started) {
      started = true;
      settings.onData!(assemble(native.hme_muxer_init_segment, []));
    }
    for (const sample of video) videoTime += durationOf(sample);
    let count = 0;
    while (count < audio.length && (isLast || audioTime < videoTime)) audioTime += audio[count++].duration!;
    const sounds = audio.splice(0, count);
    const samples = [...video, ...sounds]; // The order hme_muxer_fragment prescribes.
    video.forEach(sample => record(VIDEO, sample));
    sounds.forEach(sample => record(AUDIO, sample));
    video = [];
    settings.onData!(assemble(native.hme_muxer_fragment, samples.map(sample => sample.data)));
  };

  const setAudio = (track: AudioTrack, config: Uint8Array, delay: number): void =>
    withBytes([config], at =>
      native.hme_muxer_audio(muxer, track.codec === "aac" ? 0 : 1, track.sampleRate, track.numberOfChannels, delay, at, config.length),
    );

  const describeSounds = (track: AudioTrack): void => {
    const complete = completeTrack(track);
    const { config, delay, ...actual } = headerOf(native, complete);
    setAudio({ ...track, ...actual }, config, delay);
    soundTrack = complete;
  };

  const describeChunks = (track: AudioTrack): void => {
    const config = describeAudio(track);
    setAudio(track, config, 0);
    // WebKit on Linux says that each packet lasts as long as all the sound it was given, so that
    // is asked only where nothing else tells.
    const standard = 1024 / track.sampleRate;
    const isPlain = isPlainAac(config, track.sampleRate);
    audioDuration = track.codec === "opus" ? opusDuration : (_, own) => (own && !isPlain ? own / 1e6 : standard);
    soundTrack = undefined;
  };

  /** Until it is written, the header follows what really comes. */
  const settle = (next: "sounds" | "chunks"): void => {
    if (kind && kind !== next) throw new Error("A video can have audio from addAudio or from addAudioChunk, but not from both");
    if (!!soundTrack !== (next === "sounds")) {
      if (started) throw new Error("With onData, addAudioTrack needs a bitrate for addAudio, and none for addAudioChunk");
      (next === "sounds" ? describeSounds : describeChunks)(audioTrack!);
    }
    kind = next;
  };

  return {
    setVideo(sps, pps) {
      const next = joinBytes([sps, pps].flatMap(set => [new Uint8Array([0, 0, set.length >> 8, set.length]), set]));
      if (hasVideo) {
        if (next.length === sets.length && next.every((byte, i) => byte === sets[i])) return;
        // The header has room for one pair. From here on every key frame brings its own, and so do
        // the earlier ones that are still here, because players may jump back to them.
        if (!setsInSamples) video.forEach(sample => { if (sample.isKey) sample.data = joinBytes([sets, sample.data]); });
        setsInSamples = true;
        sets = next;
        return;
      }
      sets = next;
      hasVideo = true;
      withBytes([sps, pps], (spsAt, ppsAt) =>
        native.hme_muxer_video(muxer, settings.width, settings.height, matrixOf(settings), spsAt, sps.length, ppsAt, pps.length),
      );
    },

    addVideo(data, isKey, duration) {
      if (isKey && settings.onData && video.length) flushFragment(false);
      video.push({ data: isKey && setsInSamples ? joinBytes([sets, data]) : data, isKey, duration });
    },

    addAudioTrack(track) {
      if (audioTrack) throw new Error("There is already an audio track");
      if (started) throw new Error("Add the audio track before the second group of pictures when using onData");
      if (track.codec !== "aac" && track.codec !== "opus") throw new Error(`Unsupported audio codec: ${String(track.codec)}`);
      (track.bitrate === undefined ? describeChunks : describeSounds)(track);
      audioTrack = { ...track };
    },

    useSoundTrack({ sampleRate, numberOfChannels }) {
      if (!audioTrack) this.addAudioTrack(completeTrack({ codec: "aac", sampleRate, numberOfChannels }));
      settle("sounds");
      return soundTrack!;
    },

    addSound(data, duration) {
      audio.push({ data, isKey: true, duration });
    },

    addAudioChunk(chunk, duration) {
      if (!audioTrack) throw new Error("Call addAudioTrack before addAudioChunk");
      checkDuration(duration);
      settle("chunks");
      let data: Uint8Array;
      let own: number | null | undefined;
      if ("copyTo" in chunk) {
        data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        own = chunk.duration;
      } else {
        data = toBytes(chunk).slice();
      }
      audio.push({ data, isKey: true, duration: duration ?? audioDuration(data, own) });
    },

    finish() {
      if (!hasVideo) throw new Error("No frames were added");
      if (settings.onData) {
        flushFragment(true);
        return new Uint8Array(0);
      }
      const media: Uint8Array[] = [];
      let nextAudio = 0;
      const addAudioUntil = (time: number): void => {
        while (nextAudio < audio.length && audioTime < time) {
          const sample = audio[nextAudio++];
          record(AUDIO, sample);
          media.push(sample.data);
          audioTime += sample.duration!;
        }
      };
      let switchAt = 0;
      for (const sample of video) {
        if (videoTime >= switchAt) {
          switchAt = videoTime + INTERLEAVE;
          addAudioUntil(switchAt);
        }
        record(VIDEO, sample);
        media.push(sample.data);
        videoTime += durationOf(sample);
      }
      addAudioUntil(Infinity);
      return assemble(native.hme_muxer_faststart, media);
    },

    destroy: () => native.hme_muxer_destroy(muxer),
  };
};
