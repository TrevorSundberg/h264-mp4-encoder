// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)

/// <reference lib="dom" />
/** Where to load the WebAssembly from. By default it is embedded in the JavaScript. */
export type WasmSource = string | URL | Response | BufferSource | WebAssembly.Module;
export interface ModuleOptions {
    /**
     * Load a separate .wasm file instead of the embedded one: a URL, a Response, the bytes, or a
     * compiled module. The package ships `h264-mp4-encoder/simd.wasm` and, for engines without
     * WebAssembly SIMD, `h264-mp4-encoder/scalar.wasm`.
     */
    wasm?: WasmSource;
}
/** Raw bytes. A string is encoded as UTF-8, as version 1 did. */
export type FrameBuffer = ArrayBufferLike | ArrayBufferView | string;
/** Layout of a raw frame. All are tightly packed with no padding between rows. 2.1 added `"rgb"` and `"bgr"`, with 3 bytes per pixel. */
export type PixelFormat = "rgba" | "bgra" | "rgb" | "bgr" | "i420" | "nv12";
/** RGB to YUV matrix, also written into the file so that players reproduce the same colors. */
export type ColorSpace = "bt709" | "bt601";
export type CanvasLike = HTMLCanvasElement | OffscreenCanvas;
export interface FrameOptions {
    /** Seconds this frame stays on screen. Defaults to `1 / frameRate`. */
    duration?: number;
}
export interface AudioTrack {
    codec: "aac" | "opus";
    sampleRate: number;
    numberOfChannels: number;
    /**
     * Codec setup bytes: the AudioSpecificConfig for AAC, or the OpusHead packet for Opus. This is
     * `metadata.decoderConfig.description` from a WebCodecs AudioEncoder. If omitted, a standard
     * one is derived from the other fields.
     */
    description?: ArrayBufferLike | ArrayBufferView;
    /**
     * 2.1: Bits per second for all channels together, for `addAudio`. Opus varies around it with the
     * content.
     * @default 64000 for each channel with AAC and 48000 with Opus, but at most 1.5 times the sample rate
     */
    bitrate?: number;
}
type SampleType = "u8" | "s8" | "alaw" | "ulaw" | `${"s16" | "s24" | "s32" | "f32" | "f64"}${"" | "be"}`;
/**
 * Type of raw samples: unsigned or signed integers that use their whole range, or floating point
 * numbers from -1 to 1. `"s24"` has 3 bytes. Little-endian without `"be"`. The channels alternate,
 * or with `"-planar"`, all samples of the first come before those of the second.
 */
export type SampleFormat = SampleType | `${SampleType}-planar`;
export interface RawAudio {
    /** The samples of all channels, or an array for each channel. */
    data: ArrayBufferLike | ArrayBufferView | readonly ArrayBufferView[];
    /** Only needed if `data` is not an Int8Array, Int16Array, Int32Array, Float32Array or Float64Array, which say it themselves. */
    format?: SampleFormat;
    /** From 1000 to 1000000. Rounded to a whole number. */
    sampleRate: number;
    /**
     * Up to 8, in the order of WAV files: left, right, center, bass, then the sides of 5.1, or the
     * back and then the sides of 7.1. With 4, they are left, right and the two behind. Not needed with
     * an array for each channel.
     */
    numberOfChannels?: number;
}
/** A complete WAV file. */
export interface WavAudio {
    data: ArrayBufferLike | ArrayBufferView;
    format: "wav";
}
/** The part of a Web Audio AudioBuffer that is used. */
export interface AudioBufferLike {
    readonly sampleRate: number;
    readonly numberOfChannels: number;
    getChannelData(channel: number): Float32Array;
}
/** The part of a WebCodecs AudioData that is used. */
export interface AudioDataLike {
    readonly format: string | null;
    readonly sampleRate: number;
    readonly numberOfChannels: number;
    allocationSize(options: {
        planeIndex: number;
    }): number;
    copyTo(destination: Uint8Array, options: {
        planeIndex: number;
    }): void;
}
/** Raw audio, such as an AudioBuffer from `decodeAudioData`, an AudioData, or samples of any format. */
export type AudioSource = RawAudio | WavAudio | AudioBufferLike | AudioDataLike;
/** The part of a WebCodecs EncodedAudioChunk that is used. */
export interface AudioChunkLike {
    readonly byteLength: number;
    /** Microseconds. */
    readonly duration?: number | null;
    copyTo(destination: Uint8Array): void;
}
/** What both encoders have for audio that is already encoded, for example by a WebCodecs AudioEncoder. */
export interface AudioInput {
    /**
     * Declares the audio track. Call once, before the first `addAudioChunk`, and with `onData` also
     * before the second group of pictures. For `addAudio` it is optional: it chooses the codec, the
     * bitrate, and the sample rate and channels that everything is converted to.
     */
    addAudioTrack(track: AudioTrack): void;
    /**
     * Adds one encoded audio packet, without ADTS or Ogg framing. `duration` is in seconds. By
     * default it is what an Opus packet says, and 1024 samples for AAC, except for variants of AAC
     * with other sizes, if the chunk has a duration of its own.
     */
    addAudioChunk(chunk: AudioChunkLike | ArrayBufferLike | ArrayBufferView, duration?: number): void;
}
/** A tiny in-memory file system that holds finished videos. */
export interface FileSystem {
    readFile(path: string, options: {
        encoding: "utf8";
        flags?: string;
    }): string;
    readFile(path: string, options?: {
        encoding?: "binary";
        flags?: string;
    }): Uint8Array;
    writeFile(path: string, data: string | ArrayBufferView, options?: {
        flags?: string;
    }): void;
    unlink(path: string): void;
    rename(from: string, to: string): void;
    mkdir(path: string, mode?: number): void;
    readdir(path: string): string[];
    stat(path: string): {
        size: number;
    };
}
/** Options shared by both encoders. */
export interface VideoSettings {
    /**
     * Width of the frames. Required. H.264 has only even sizes, so the last column of an odd width is
     * repeated, and the video is one pixel wider.
     */
    width: number;
    /** Height of the frames. Required. The last row of an odd height is repeated, too. */
    height: number;
    /**
     * Frames per second; fractions such as 29.97 are fine. It may change until `finalize()`, and
     * applies to every frame that was added without its own duration.
     * @default 30
     */
    frameRate: number;
    /**
     * Target bitrate in kilobits per second. Overrides `quantizationParameter` unless 0. Several
     * workers can end up to about 15% below it on videos of a few seconds.
     * @default 0
     */
    kbps: number;
    /**
     * 0 is the best quality per bit and 10 is the fastest. 2 is usually 1.5 to 2 times as fast as 0,
     * for files 2 to 15% larger at the same quality. 3 to 6 save up to another fifth of the time. 3
     * and 4 make files of about the same size as 2, 5 and 6 larger ones of camera footage. 7 is the
     * same as 6.
     * From 8 on there is no deblocking filter, so the edges of blocks can become visible.
     * @default 0
     */
    speed: number;
    /**
     * Higher means better compression, and lower means better quality [10..51].
     * @default 33
     */
    quantizationParameter: number;
    /**
     * Distance between key frames. 0 makes only the first frame a key frame.
     * @default 20. The worker encoder uses fewer above 1080p, so that all workers have enough to do:
     * 12 at 2560x1440 and 5 at 3840x2160, for example.
     */
    groupOfPictures: number;
    /**
     * Suppress temporal noise. Only has an effect when `speed` is 0 or 1.
     * @default false
     */
    temporalDenoise: boolean;
    /**
     * Split frames into slices of about this many bytes. 0 means one slice per frame.
     * @default 0
     */
    desiredNaluBytes: number;
    /**
     * How RGB is converted, and how the file is labeled. For YUV input, set it to what your data uses.
     * @default "bt709"
     */
    colorSpace: ColorSpace;
    /**
     * Receive the file piece by piece as a fragmented MP4, instead of holding all of it in memory
     * until the end. Pieces arrive in order, one per group of pictures; `finalize()` then returns
     * an empty array.
     */
    onData: ((data: Uint8Array) => void) | null;
}
/** Encodes on the calling thread. The same interface as version 1, plus the additions marked 2.0. */
export interface H264MP4Encoder extends VideoSettings, AudioInput {
    /**
     * Name of the file in `FS` that `finalize()` writes.
     * @default "output.mp4"
     */
    outputFilename: string;
    /**
     * Log every frame to the console.
     * @default false
     */
    debug: boolean;
    /**
     * Starts a video. After this, the size, `groupOfPictures`, `temporalDenoise`,
     * `desiredNaluBytes`, `colorSpace` and `onData` are locked until `finalize()`.
     */
    initialize(): void;
    /** Adds a frame of planar YUV 4:2:0 (I420): all of Y, then U and V, which have half the width and height, rounded up. */
    addFrameYuv(buffer: FrameBuffer, options?: FrameOptions): void;
    /** Adds an RGBA frame (`width * height * 4` bytes), such as `getImageData().data`. Alpha is ignored. */
    addFrameRgba(buffer: FrameBuffer, options?: FrameOptions): void;
    /** 2.0: Adds a raw frame in any supported layout. */
    addFrame(buffer: FrameBuffer, format: PixelFormat, options?: FrameOptions): void;
    /** 2.0: Adds the current content of a canvas of any context type. Transparent parts are blended with black. */
    addFrameCanvas(canvas: CanvasLike, options?: FrameOptions): void;
    /**
     * 2.1: Encodes raw audio, with AAC if `addAudioTrack` did not choose Opus. The first sample plays
     * with the first frame, and each call continues where the last one ended. The rate and the
     * channels may change. An AudioData is left open; close it yourself. With `onData`, call this or
     * `addAudioTrack` with a `bitrate` before the second group of pictures.
     */
    addAudio(source: AudioSource): void;
    /** Finishes the video, stores it in `FS` as `outputFilename`, and (2.0) returns it. */
    finalize(): Uint8Array;
    /** Frees all memory. The encoder must not be used again; files in `FS` remain. */
    delete(): void;
    /** Finished videos. Shared by all encoders. */
    FS: FileSystem;
}
/** The browser's own VideoFrame, which TypeScript only knows since 5.1. */
type BrowserVideoFrame = typeof globalThis extends {
    VideoFrame: {
        prototype: infer Frame;
    };
} ? Frame : never;
/**
 * Anything the browser can draw, or a raw frame with its layout. The transparent parts of a canvas,
 * ImageBitmap or VideoFrame are blended with black. ImageData and raw frames ignore alpha, and so do
 * VideoFrames made from RGBA bytes in Firefox and ImageBitmaps that are not premultiplied in WebKit.
 */
export type FrameSource = CanvasLike | ImageBitmap | BrowserVideoFrame | ImageData | RawFrame;
export interface RawFrame {
    data: ArrayBufferLike | ArrayBufferView;
    format: PixelFormat;
    /**
     * Hand the memory over instead of copying it. `data` becomes unusable.
     * @default false
     */
    transfer?: boolean;
}
export interface WorkerEncoderOptions extends ModuleOptions, Partial<VideoSettings> {
    width: number;
    height: number;
    /**
     * Number of worker threads. Groups of pictures are encoded in parallel, so more than one only
     * helps if `groupOfPictures` is not 0 and the video is longer than one group. Fewer are started
     * if `maxQueuedFrames` is too small to keep all of them busy.
     * @default one less than the number of logical processors, between 1 and 8
     */
    workers?: number;
    /**
     * How many frames may wait inside the workers before `addFrame` stops resolving at once, at
     * least one per worker. A queued frame takes `width * height * 1.5` bytes.
     * @default one group per worker, or 60 if `groupOfPictures` is 0, limited to 512 MB
     */
    maxQueuedFrames?: number;
    /**
     * What encodes the video.
     * @default "wasm"
     */
    backend?: Backend;
    /**
     * Whether canvases may be captured on the graphics card in the way that is fastest in each
     * browser. It never changes the file.
     *
     * - In Chromium, once reading a canvas has held up a video, one more worker converts canvases of
     *   640x360 or more to YUV, first with WebGL2 and in long videos with WebGPU.
     * - In Firefox, and in browsers without `VideoFrame`, WebGL2 canvases of that size are converted
     *   inside their own context. All of its state is put back before `addFrame` returns, but the
     *   context has to live until the promise resolves: if it is lost before, `addFrame` rejects, and
     *   the video goes on without that frame.
     * - In Firefox, other canvases go through an `ImageBitmap`.
     *
     * `false` turns all of it off, in case a graphics driver causes trouble.
     * @default true
     */
    gpu?: boolean;
    /**
     * Where the worker script comes from. The default is a Blob URL, which needs no setup; a page
     * whose Content-Security-Policy forbids `blob:` workers can host `h264-mp4-encoder/worker`
     * itself and pass its URL, or a function that creates the worker.
     */
    worker?: string | URL | (() => Worker);
}
/**
 * What encodes the video in the worker encoder.
 *
 * - `"wasm"` is the encoder of this library. Its output is the same in every browser and in Node.
 * - `"webcodecs"` is the browser's own encoder, in hardware if that works. Its output, speed and
 *   quality differ between browsers, machines and even drivers. Creating the encoder rejects where
 *   it is not available, such as in Node, on pages without https, or for sizes it does not support.
 * - `"webgpu"` is experimental: an encoder in compute shaders, which runs on the graphics card. It is faster than
 *   `"wasm"` on a separate card, but slower on the integrated graphics of many laptops. The first
 *   one of a page takes 1 to 3 seconds to start, and later ones of the same size a few milliseconds.
 *   It is a file of its own, which has to be loaded too: with `import "h264-mp4-encoder/webgpu"`, or
 *   with a `<script>` for `dist/h264-mp4-encoder.webgpu.min.js`. Creating the encoder rejects where
 *   WebGPU is not available. If the graphics card is lost, for example because its driver restarts,
 *   everything rejects, as the frames on it cannot be recovered.
 * - `"auto"` measures `"wasm"` and `"webcodecs"` and uses the faster one, which is often `"wasm"` because that spreads
 *   the work over several threads. It measures with a picture of average detail, and stays with
 *   `"wasm"` if the difference is small, so for very detailed videos the other may be faster.
 *   Measuring can delay the start by 0.7 seconds, at most twice per page for the same settings. The
 *   first video of a page may use `"wasm"` without measuring, as Chrome and Edge need a second to
 *   find their hardware.
 *
 * If the browser's encoder fails halfway, `"webcodecs"` rejects. With `"auto"`, ours continues from
 * the first missing frame, so nothing is lost. From there on, key frames carry parameter sets of
 * their own. With `onData`, the pieces from before the failure cannot get theirs any more, so some
 * players may show errors when they jump back to them.
 *
 * With `"webgpu"`, `speed`, `temporalDenoise`, `desiredNaluBytes`, `workers` and `gpu` have no
 * effect, `maxQueuedFrames` is at most 3, `groupOfPictures` is 20 by default at every size, and the
 * file may differ between graphics cards.
 *
 * With the browser's encoder, the settings mean the following.
 *
 * - `kbps` is only a wish: Firefox may use twice as much in the first seconds. A change waits for
 *   the next key frame, or begins a new one if `groupOfPictures` is 0.
 * - `quantizationParameter` works as usual if the browser can hold the quality constant, as
 *   hardware encoders in Chrome and Edge can. Otherwise, `"auto"` uses `"wasm"`, and `"webcodecs"`
 *   uses a bitrate that is about right for average videos, so the quality varies with the content.
 * - `groupOfPictures` is the largest distance, as browsers may add key frames of their own, also if
 *   it is 0. Its default is always 20.
 * - `speed`, `temporalDenoise`, `desiredNaluBytes` and `workers` have no effect.
 * - `maxQueuedFrames` does not count the frames that the browser has accepted but not finished.
 */
export type Backend = "wasm" | "webcodecs" | "webgpu" | "auto";
/** Encodes in worker threads, leaving the calling thread free. */
export interface H264MP4WorkerEncoder extends AudioInput {
    /** May change until `finalize()`; see {@link VideoSettings.frameRate}. */
    frameRate: number;
    /** These apply to frames added after the change. */
    kbps: number;
    speed: number;
    quantizationParameter: number;
    /** Number of worker threads in use. None with the backend `"webgpu"`. */
    readonly workers: number;
    /** What encodes the video. With `"auto"`, it may change to `"wasm"` until `finalize()` is done. */
    readonly backend: Exclude<Backend, "auto">;
    /**
     * Adds a frame. The source is captured before this returns, so a canvas may be redrawn right
     * away, but await the promise before adding the next frame: it resolves when there is room.
     * An ImageBitmap or VideoFrame is left open; close it yourself.
     */
    addFrame(source: FrameSource, options?: FrameOptions): Promise<void>;
    /**
     * 2.1: Encodes raw audio in a thread of its own, with AAC if `addAudioTrack` did not choose Opus.
     * The first sample plays with the first frame, and each call continues where the last one ended.
     * The rate and the channels may change. The samples are copied before this returns, and the
     * promise resolves when there is room for more. An AudioData is left open; close it yourself. With
     * `onData`, call this or `addAudioTrack` with a `bitrate` before the second group of pictures.
     */
    addAudio(source: AudioSource): Promise<void>;
    /** Waits for all frames and sounds and returns the finished MP4. */
    finalize(): Promise<Uint8Array>;
    /** Stops the workers and frees all memory. Also call this to abandon a video halfway. */
    delete(): void;
}
export {};
/** Constructs an encoder that runs on the calling thread, once the WebAssembly is ready. */
export declare const createH264MP4Encoder: (options?: ModuleOptions) => Promise<H264MP4Encoder>;
/** Constructs an encoder that runs in worker threads, once all of them are ready. */
export declare const createH264MP4WorkerEncoder: (options: WorkerEncoderOptions) => Promise<H264MP4WorkerEncoder>;
declare const HME: { createH264MP4Encoder: typeof createH264MP4Encoder; createH264MP4WorkerEncoder: typeof createH264MP4WorkerEncoder };
export default HME;
