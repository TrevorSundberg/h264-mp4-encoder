// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
import { createSoundEncoder, readSound, type SoundEncoder } from "./audio.js";
import { grabCanvas } from "./canvas.js";
import { createContainer, type Container } from "./container.js";
import { fileSystem } from "./file-system.js";
import { createFrameEncoder, type FrameEncoder } from "./frames.js";
import { FORMATS, frameSize, instantiate, loadModule, toBytes, type Native } from "./native.js";
import { checkDuration, checkRate, checkSettings, DEFAULTS } from "./settings.js";
import type { FrameBuffer, FrameOptions, H264MP4Encoder, ModuleOptions, PixelFormat, VideoSettings } from "./types.js";

type Properties = VideoSettings & Pick<H264MP4Encoder, "outputFilename" | "debug">;

/** Properties that size the encoder, and so cannot change while it runs. */
const LOCKED: readonly string[] = [
  "width", "height", "groupOfPictures", "temporalDenoise", "desiredNaluBytes", "colorSpace", "onData",
];

/** Settings that version 1 rounded down. */
const INTEGERS: readonly string[] = [
  "width", "height", "kbps", "speed", "quantizationParameter", "groupOfPictures", "desiredNaluBytes",
];

/** Constructs an encoder that runs on the calling thread, once the WebAssembly is ready. */
export const createH264MP4Encoder = async (options: ModuleOptions = {}): Promise<H264MP4Encoder> => {
  let native: Native | undefined = await instantiate(await loadModule(options.wasm));

  // All state lives in this closure and none on the returned object. The object therefore keeps
  // working behind a Proxy, which is how Vue and MobX wrap whatever is stored in their state.
  const properties: Properties = { ...DEFAULTS, outputFilename: "output.mp4", debug: false };
  let video: { frames: FrameEncoder; container: Container; count: number; sounds?: SoundEncoder } | undefined;

  const current = () => {
    if (!native) throw new Error("The encoder was deleted");
    if (!video) throw new Error("Function initialize has not been called");
    return video;
  };

  const addFrame = (buffer: FrameBuffer, format: PixelFormat, frameOptions?: FrameOptions): void => {
    const state = current();
    const { frames, container } = state;
    if (!FORMATS.includes(format)) throw new RangeError(`Unknown pixel format: ${String(format)}`);
    checkDuration(frameOptions?.duration);
    checkRate(properties);
    const bytes = typeof buffer === "string" ? new TextEncoder().encode(buffer) : toBytes(buffer);
    const expected = frameSize(properties.width, properties.height, format);
    if (bytes.length !== expected) {
      throw new RangeError(`A ${properties.width}x${properties.height} ${format} frame has ${expected} bytes, not ${bytes.length}`);
    }

    frames.input(format).set(bytes);
    frames.setRate(properties);
    const { data, isKey } = frames.encode(format);
    if (!state.count) {
      const { sps, pps } = frames.parameterSets();
      container.setVideo(sps, pps);
    }
    container.addVideo(data, isKey, frameOptions?.duration);
    if (properties.debug) console.log(`frame=${state.count}, key=${isKey}, bytes=${data.length}`);
    ++state.count;
  };

  const encoder: Omit<H264MP4Encoder, keyof Properties> = {
    initialize() {
      if (!native) throw new Error("The encoder was deleted");
      if (video) throw new Error("Cannot call initialize more than once without calling finalize");
      checkSettings(properties);
      video = { frames: createFrameEncoder(native, properties), container: createContainer(native, properties), count: 0 };
    },
    addFrameYuv: (buffer, frameOptions) => addFrame(buffer, "i420", frameOptions),
    addFrameRgba: (buffer, frameOptions) => addFrame(buffer, "rgba", frameOptions),
    addFrame,
    addFrameCanvas(canvas, frameOptions) {
      current();
      addFrame(grabCanvas(canvas, properties.width, properties.height), "rgba", frameOptions);
    },
    addAudioTrack: track => current().container.addAudioTrack(track),
    addAudioChunk: (chunk, duration) => current().container.addAudioChunk(chunk, duration),
    addAudio(source) {
      const state = current();
      const sound = readSound(source);
      const track = state.container.useSoundTrack(sound);
      state.sounds ??= createSoundEncoder(native!, track, state.container.addSound);
      state.sounds.add(sound);
    },
    finalize() {
      const { frames, container, count, sounds } = current();
      checkRate(properties);
      if (!count) throw new Error("No frames were added"); // More can follow.
      sounds?.finish();
      const file = container.finish(); // If onData throws, finalize may be called again.
      sounds?.destroy();
      container.destroy();
      frames.destroy();
      video = undefined;
      if (!properties.onData) fileSystem.writeFile(properties.outputFilename, file);
      return file;
    },
    delete() {
      video = undefined;
      native = undefined; // The only reference to this encoder's linear memory.
    },
    FS: fileSystem,
  };

  for (const name of Object.keys(properties) as (keyof Properties)[]) {
    Object.defineProperty(encoder, name, {
      configurable: true,
      enumerable: true,
      get: () => properties[name],
      set(value) {
        if (video && LOCKED.includes(name)) throw new Error(`Cannot set ${name} after initialize`);
        (properties as unknown as Record<string, unknown>)[name] = INTEGERS.includes(name) && typeof value === "number" ? Math.trunc(value) : value;
      },
    });
  }
  return encoder as H264MP4Encoder;
};
