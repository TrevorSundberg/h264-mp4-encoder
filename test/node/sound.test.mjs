// Raw audio that the library encodes itself.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decode, ffmpeg, hasFfmpeg, needsFfmpeg, probe, save } from "../support/ffmpeg.mjs";
import { patterns } from "../support/frames.mjs";
import { audioTrack, videoTrack } from "../support/mp4.mjs";
import { HME } from "../support/package.mjs";
import { channelOf, FORMATS, pack, signalToNoise, sine, wav } from "../support/sound.mjs";

const [width, height] = [64, 48];
const frames = patterns(width, height, 30);
const CODECS = ["aac", "opus"];

/** Both encoders behind one asynchronous interface. */
const OPEN = {
  async sync(settings) {
    const encoder = Object.assign(await HME.createH264MP4Encoder(), { width, height, ...settings });
    encoder.initialize();
    return { encoder, add: data => encoder.addFrameRgba(data) };
  },
  async worker(settings) {
    const encoder = await HME.createH264MP4WorkerEncoder({ width, height, workers: 1, ...settings });
    return { encoder, add: data => encoder.addFrame({ data, format: "rgba" }) };
  },
};

/** A file with 30 frames and the given sounds. */
async function encode(sounds, { track, open = OPEN.sync, count = 30, settings } = {}) {
  const pieces = [];
  const { encoder, add } = await open(settings === "fragmented" ? { groupOfPictures: 10, onData: piece => pieces.push(piece) } : settings);
  try {
    if (track) encoder.addAudioTrack(track);
    for (const sound of sounds) await encoder.addAudio(sound);
    for (const frame of frames.slice(0, count)) await add(frame);
    const file = await encoder.finalize();
    return pieces.length ? new Uint8Array(Buffer.concat(pieces)) : file;
  } finally {
    encoder.delete();
  }
}
const packetsOf = file => audioTrack(file).samples.map(({ data }) => Buffer.from(data).toString("base64"));
const decodeSound = path => ffmpeg(path, "-map", "0:a:0", "-f", "s16le");

const RATE = 48000;
const left = sine(RATE, 440, RATE);
const right = sine(RATE, 1234, RATE, 0.3);
const stereo = { data: [left, right], sampleRate: RATE };

for (const codec of CODECS) {
  const track = { codec, sampleRate: RATE, numberOfChannels: 2, bitrate: 128000 };

  for (const [name, open] of Object.entries(OPEN)) {
    for (const settings of [undefined, "fragmented"]) {
      test(`${codec}, ${name}${settings ? `, ${settings}` : ""}: it sounds the same, at the right time`, async () => {
        const file = await encode([stereo], { track, open, settings });
        assert.equal(videoTrack(file).samples.length, 30);
        const { samples, codec: box, timescale } = audioTrack(file);
        assert.equal(box, codec === "aac" ? "mp4a" : "Opus");
        assert.equal(timescale, RATE);
        const size = samples.reduce((sum, { data }) => sum + data.length, 0);
        assert.ok(size > 6000 && size < 24000, `${size} bytes for a second at 128 kbps`);
        if (!hasFfmpeg) return;
        const path = save(file);
        const stream = probe(path).streams.find(({ codec_type }) => codec_type === "audio");
        assert.deepEqual([stream.codec_name, stream.channels, stream.sample_rate], [codec, 2, String(RATE)]);
        assert.equal(decode(path, width, height).length, 30);
        const sound = decodeSound(path);
        const length = sound.length / 4;
        assert.ok(length >= RATE && length < RATE + 1024, `${length} samples`);
        for (const [i, expected] of [left, right].entries()) {
          const ratio = signalToNoise(channelOf(sound, 2, i), expected, 500, RATE - 500);
          assert.ok(ratio > 20, `channel ${i}: ${ratio} dB`);
        }
      });
    }
  }

  test(`${codec}: a worker makes the same packets, however the sound is cut`, async () => {
    const expected = packetsOf(await encode([stereo], { track }));
    const cut = sizes => {
      const parts = [];
      for (let at = 0, i = 0; at < RATE; at += sizes[i++ % sizes.length]) {
        const end = at + sizes[i % sizes.length];
        parts.push({ data: [left.subarray(at, end), right.subarray(at, end)], sampleRate: RATE });
      }
      return parts;
    };
    assert.deepEqual(packetsOf(await encode([stereo], { track, open: OPEN.worker })), expected);
    assert.deepEqual(packetsOf(await encode(cut([128, 1, 5000]), { track })), expected);
    assert.deepEqual(packetsOf(await encode(cut([20000]), { track, open: OPEN.worker })), expected);
    assert.deepEqual(packetsOf(await encode([{ ...stereo, data: [new Float32Array(0), new Float32Array(0)] }, stereo], { track })), expected);
  });

  test(`${codec}: every sample rate`, needsFfmpeg, async () => {
    await Promise.all([8000, 11025, 16000, 22050, 32000, 44100, 47999, 88200, 96000, 192000].map(async sampleRate => {
      const file = await encode([{ data: sine(sampleRate, 440, sampleRate), sampleRate, numberOfChannels: 1 }], { track: { codec, sampleRate, numberOfChannels: 1, bitrate: 64000 } });
      const path = save(file);
      const rate = Number(probe(path).streams.find(({ codec_type }) => codec_type === "audio").sample_rate);
      assert.ok(codec === "opus" ? rate === 48000 : rate >= Math.min(sampleRate, 44100) && rate <= 48000, `${sampleRate} became ${rate}`);
      const sound = decodeSound(path);
      assert.ok(sound.length / 2 >= rate && sound.length / 2 < rate + 1024, `${sampleRate}: ${sound.length / 2} samples at ${rate}`);
      const ratio = signalToNoise(channelOf(sound, 1, 0), sine(rate, 440, rate), Math.round(rate * 0.05), Math.round(rate * 0.95));
      assert.ok(ratio > 20, `${sampleRate}: ${ratio} dB`);
    }));
  });

  test(`${codec}: every number of channels, each in its place`, needsFfmpeg, async () => {
    await Promise.all(Array.from({ length: 8 }, async (_, i) => {
      const count = i + 1;
      // The fourth of 6 or more is the bass, which has only low tones.
      const channels = Array.from({ length: count }, (_, c) => sine(RATE, count > 5 && c === 3 ? 60 : 300 + 170 * c, RATE, 0.4));
      const path = save(await encode([{ data: channels, sampleRate: RATE }], { track: { codec, sampleRate: RATE, numberOfChannels: count, bitrate: 96000 * count } }));
      const stream = probe(path).streams.find(({ codec_type }) => codec_type === "audio");
      // AAC has no 4 and 7: a silent center is added to the 4, and the back of the 7 is shared by two.
      const wanted = codec === "aac" ? { 4: 5, 7: 8 }[count] ?? count : count;
      assert.equal(stream.channels, wanted);
      const sound = decodeSound(path);
      if (wanted !== count) return;
      channels.forEach((expected, c) => {
        const ratio = signalToNoise(channelOf(sound, count, c), expected, 2000, RATE - 2000);
        assert.ok(ratio > 15, `${count} channels, number ${c}: ${ratio} dB`);
      });
    }));
  });

  test(`${codec}: extreme bitrates`, needsFfmpeg, async () => {
    const sizes = await Promise.all([1, 8000, 32000, 320000, 1e8].map(async bitrate => {
      const path = save(await encode([stereo], { track: { ...track, bitrate } }));
      assert.ok(decodeSound(path).length >= RATE * 4);
      return probe(path).packets.filter(({ codec_type }) => codec_type === "audio").reduce((sum, { size }) => sum + Number(size), 0);
    }));
    sizes.slice(1).forEach((size, i) => assert.ok(size >= sizes[i], `bytes: ${sizes}`));
    assert.ok(sizes[1] < 3000 && sizes[2] < 6500, `bytes: ${sizes}`);
  });

  test(`${codec}: silence is small, and hostile samples can be decoded`, async () => {
    const silent = await encode([{ data: [new Float32Array(RATE), new Float32Array(RATE)], sampleRate: RATE }], { track });
    const size = audioTrack(silent).samples.reduce((sum, { data }) => sum + data.length, 0);
    assert.ok(size < 1500, `${size} bytes of silence`);
    if (!hasFfmpeg) return;
    assert.ok(decodeSound(save(silent)).every(byte => byte === 0));
    const values = [NaN, Infinity, -Infinity, 1e30, -1e30, 1e-40, 1, -1];
    const hostile = Float32Array.from({ length: RATE }, (_, i) => values[(i * i) % values.length]);
    assert.ok(decodeSound(save(await encode([{ data: hostile, sampleRate: RATE, numberOfChannels: 2 }], { track }))).length > RATE);
  });

  test(`${codec}: sounds shorter than a packet`, async () => {
    for (const length of [1, 100, 959, 960, 961, 1024, 1025]) {
      const file = await encode([{ data: left.subarray(0, length), sampleRate: RATE, numberOfChannels: 1 }], { track: { ...track, numberOfChannels: 1 }, count: 1 });
      const { samples } = audioTrack(file);
      assert.ok(samples.length > 0 && samples.every(({ data }) => data.length > 0), `${length} samples`);
      // ffmpeg plays nothing of an Opus file with one sample, not even if it wrote the file itself.
      if (hasFfmpeg && (codec === "aac" || length > 1)) assert.ok(decodeSound(save(file)).length / 2 >= length, `${length} samples`);
    }
    assert.equal(audioTrack(await encode([{ data: new Float32Array(0), sampleRate: RATE, numberOfChannels: 1 }], { count: 1 })), undefined);
  });
}

describe("what addAudio accepts", () => {
  const short = [left.subarray(0, 6000), right.subarray(0, 6000)];
  /** The samples as 16 bits have them, so that every larger type can have them too. */
  const exact = short.map(channel => channel.map(value => Math.round(value * 32768) / 32768));
  const source = { sampleRate: RATE, numberOfChannels: 2 };
  const encodeOne = async sound => packetsOf(await encode([sound], { count: 1 }));

  test("all formats", async () => {
    const expected = await encodeOne({ data: exact, sampleRate: RATE });
    const sizes = [];
    for (const format of FORMATS) {
      const packets = await encodeOne({ ...source, data: pack(exact, format), format });
      if (/^(.8|.law)/.test(format)) sizes.push([format, packets]);
      else assert.deepEqual(packets, expected, format);
    }
    // One byte is not enough for the same packets, but the variants must agree with each other.
    const [u8, u8Planar, s8, s8Planar, alaw, alawPlanar, ulaw, ulawPlanar] = sizes.map(([, packets]) => packets);
    for (const same of [u8Planar, s8, s8Planar]) assert.deepEqual(same, u8);
    assert.deepEqual(alawPlanar, alaw);
    assert.deepEqual(ulawPlanar, ulaw);
  });

  test("one byte per sample sounds right", needsFfmpeg, async () => {
    for (const format of ["u8", "s8", "alaw", "ulaw"]) {
      const sound = decodeSound(save(await encode([{ ...source, data: pack([left, right], format), format }], { count: 1 })));
      const ratio = signalToNoise(channelOf(sound, 2, 0), left, 500, RATE - 500);
      assert.ok(ratio > 20, `${format}: ${ratio} dB`);
    }
  });

  test("typed arrays, views, and shared memory", async () => {
    const expected = await encodeOne({ data: exact, sampleRate: RATE });
    const s16 = pack(exact, "s16");
    const shifted = new Uint8Array(s16.length + 3);
    shifted.set(s16, 3);
    const shared = new Uint8Array(new SharedArrayBuffer(s16.length));
    shared.set(s16);
    for (const [name, sound] of Object.entries({
      Int16Array: { ...source, data: new Int16Array(s16.buffer) },
      Int32Array: { ...source, data: new Int32Array(pack(exact, "s32").buffer) },
      Float32Array: { ...source, data: new Float32Array(pack(exact, "f32").buffer) },
      Float64Array: { ...source, data: new Float64Array(pack(exact, "f64").buffer) },
      ArrayBuffer: { ...source, data: s16.buffer, format: "s16" },
      Buffer: { ...source, data: Buffer.from(s16), format: "s16" },
      "an odd address": { ...source, data: shifted.subarray(3), format: "s16" },
      SharedArrayBuffer: { ...source, data: shared.buffer, format: "s16" },
      "an array for each channel": { sampleRate: RATE, data: exact.map(channel => pack([channel], "s16")), format: "s16" },
      AudioBuffer: { ...source, length: 6000, getChannelData: channel => exact[channel] },
    })) {
      assert.deepEqual(await encodeOne(sound), expected, name);
      if (name === "SharedArrayBuffer") assert.deepEqual(packetsOf(await encode([sound], { count: 1, open: OPEN.worker })), expected, `${name} in a worker`);
    }
    for (const format of ["s16", "s16-planar", "f32", "f32-planar"]) {
      const bytes = pack(exact, format);
      const isPlanar = format.endsWith("planar");
      const audioData = {
        ...source, format,
        allocationSize: () => bytes.length / (isPlanar ? 2 : 1),
        copyTo: (target, { planeIndex }) => target.set(bytes.subarray(planeIndex * target.length, (planeIndex + 1) * target.length)),
      };
      assert.deepEqual(await encodeOne(audioData), expected, `AudioData with ${format}`);
    }
  });

  test("WAV files", async () => {
    const expected = await encodeOne({ data: exact, sampleRate: RATE });
    const odd = [...Buffer.from("LIST"), 3, 0, 0, 0, 1, 2, 3, 0]; // A chunk with an odd size has a byte more.
    for (const format of ["s16", "s24", "s32", "f32", "f64"]) {
      for (const options of [{}, { extended: true }, { size: 0xffffffff }, { size: 0 }, { extra: odd }]) {
        assert.deepEqual(await encodeOne({ data: wav(exact, RATE, format, options), format: "wav" }), expected, `${format} ${JSON.stringify(options)}`);
      }
    }
    for (const format of ["u8", "alaw", "ulaw"]) {
      assert.deepEqual(await encodeOne({ data: wav(exact, RATE, format), format: "wav" }), await encodeOne({ ...source, data: pack(exact, format), format }), format);
    }
    const file = wav(exact, RATE, "s16");
    await assert.rejects(encodeOne({ data: new Uint8Array(100), format: "wav" }), { message: "This is not a WAV file" });
    await assert.rejects(encodeOne({ data: new Uint8Array(0), format: "wav" }), { message: "This is not a WAV file" });
    await assert.rejects(encodeOne({ data: file.subarray(0, 40), format: "wav" }), { message: "The WAV file has no samples" });
    const compressed = file.slice();
    compressed[20] = 17;
    await assert.rejects(encodeOne({ data: compressed, format: "wav" }), { message: "Unsupported WAV file: format 17 with 16 bits" });
  });

  test("WAV files with something after the samples", async () => {
    const expected = await encodeOne({ data: exact, sampleRate: RATE });
    const tail = [...Buffer.from("LIST"), 200, 0, 0, 0, ...Array(200).fill(99)];
    for (const options of [{ tail }, { tail, isLong: true }, { isLong: true }]) {
      assert.deepEqual(await encodeOne({ data: wav(exact, RATE, "s16", options), format: "wav" }), expected, Object.keys(options).join());
    }
    const empty = wav([[], []], RATE, "s16", { tail });
    assert.equal(audioTrack(await encode([{ data: empty, format: "wav" }], { count: 1 })), undefined);
  });

  test("the speakers of a WAV file", async () => {
    const [a, b, c, d] = [440, 700, 1100, 1700].map(frequency => sine(RATE, frequency, 6000, 0.2).map(value => Math.round(value * 32768) / 32768));
    const none = new Float32Array(6000);
    const encodeFor = async (sound, numberOfChannels) => packetsOf(await encode([sound], { count: 1, track: { codec: "aac", sampleRate: RATE, numberOfChannels, bitrate: 128000 } }));
    for (const [name, mask, channels, usual] of [
      ["3.1", 0xf, [a, b, c, d], [a, b, c, d, none, none]],
      ["2.1", 0xb, [a, b, d], [a, b, none, d, none, none]],
      ["4.0", 0x107, [a, b, c, d], [a, b, c, none, d, none, none]],
      ["5.1 with its sides", 0x60f, [a, b, c, none, d, a], [a, b, c, none, d, a]],
      ["a mask for fewer channels", 0x3, [a, b, c], [a, b, c]],
      ["speakers in the ceiling", 0x5003, [a, b, c, d], [a, b, c, d]],
    ]) {
      const sound = { data: wav(channels, RATE, "s16", { mask }), format: "wav" };
      for (const count of [2, 6]) assert.deepEqual(await encodeFor(sound, count), await encodeFor({ data: usual, sampleRate: RATE }, count), `${name} as ${count} channels`);
    }
  });

  test("many changes neither delay the sound nor interrupt it", async () => {
    const lengthOf = async (sounds, track) => {
      const { samples } = audioTrack(await encode(sounds, { count: 1, track: { codec: "opus", sampleRate: RATE, numberOfChannels: 2, bitrate: 64000, ...track } }));
      return samples.reduce((sum, { duration }) => sum + duration, 0);
    };
    const pieceOf = (sampleRate, numberOfChannels) => ({ data: new Float32Array(128 * numberOfChannels), sampleRate, numberOfChannels });
    const delay = (await lengthOf([{ data: new Float32Array(9600), sampleRate: RATE, numberOfChannels: 1 }])) - 9600;
    for (const [first, second] of [[pieceOf(44100, 1), pieceOf(44100, 2)], [pieceOf(44100, 1), pieceOf(32000, 1)], [pieceOf(11025, 3), pieceOf(96000, 1)]]) {
      const length = await lengthOf(Array.from({ length: 1000 }, (_, i) => (i % 2 ? second : first))) - delay;
      const expected = 500 * 128 * (RATE / first.sampleRate + RATE / second.sampleRate);
      assert.ok(length >= expected - 1e-6 && length < expected + 1, `${length} samples instead of ${expected}`);
    }
    // The same sound, first in one channel and then in two, is the same as in two from the start.
    const tone = sine(44100, 440, 8820);
    const track = { codec: "aac", sampleRate: RATE, numberOfChannels: 2, bitrate: 128000 };
    const encodeAll = async sounds => packetsOf(await encode(sounds, { count: 1, track }));
    const [head, rest] = [tone.subarray(0, 4001), tone.subarray(4001)];
    assert.deepEqual(await encodeAll([{ data: [head], sampleRate: 44100 }, { data: [rest, rest], sampleRate: 44100 }]), await encodeAll([{ data: [tone, tone], sampleRate: 44100 }]));
  });

  test("another rate and other channels halfway", needsFfmpeg, async () => {
    const sounds = [stereo, { data: sine(8000, 440, 8000), sampleRate: 8000, numberOfChannels: 1 }, { data: Array(6).fill(sine(96000, 440, 96000, 0.1)), sampleRate: 96000 }];
    const sound = channelOf(decodeSound(save(await encode(sounds, { track: { codec: "aac", sampleRate: RATE, numberOfChannels: 2 } }))), 2, 0);
    assert.ok(sound.length >= 3 * RATE && sound.length < 3 * RATE + 1024, `${sound.length} samples`);
    // Left, center and the left side: 0.1 + 0.071 + 0.071
    for (const [second, gain] of [0.5, 0.5, 0.2414].entries()) {
      const ratio = signalToNoise(sound.subarray(second * RATE), sine(RATE, 440, RATE, gain), 3000, RATE - 3000);
      assert.ok(ratio > 20, `second ${second}: ${ratio} dB`);
    }
  });
});

for (const [name, open] of Object.entries(OPEN)) {
  test(`${name}: errors`, async () => {
    const { encoder, add } = await open();
    const refuses = (sound, message) => assert.rejects(async () => encoder.addAudio(sound), { message });
    const data = new Uint8Array(12);
    const sampleRate = 48000;
    await refuses({ data, sampleRate, numberOfChannels: 1 }, "The audio data needs a format, such as \"s16\"");
    await refuses({ data: [], sampleRate }, "The audio data has no channels");
    const kind = "Audio data must be a typed array or an ArrayBuffer";
    for (const wrong of [undefined, null, new Blob([data]), 12, "text", [0.1, 0.2]]) {
      await refuses({ data: wrong, format: "f32", sampleRate, numberOfChannels: Array.isArray(wrong) ? 2 : 1 }, kind);
    }
    await refuses({ data: new Blob([data]), format: "wav" }, kind);
    await refuses({ data, format: "mp3", sampleRate, numberOfChannels: 1 }, "Unknown audio format: mp3");
    await refuses({ data, format: "u8be", sampleRate, numberOfChannels: 1 }, "Unknown audio format: u8be");
    await refuses({ data, format: "s16", numberOfChannels: 1 }, "sampleRate must be from 1000 to 1000000, not undefined");
    await refuses({ data, format: "s16", sampleRate }, "numberOfChannels must be from 1 to 8, not undefined");
    await refuses({ data, format: "s16", sampleRate, numberOfChannels: 9 }, "numberOfChannels must be from 1 to 8, not 9");
    await refuses({ data, format: "s16", sampleRate, numberOfChannels: 1.5 }, "numberOfChannels must be an integer, not 1.5");
    await refuses({ data, format: "s16", sampleRate, numberOfChannels: 4 }, "12 bytes are not a whole number of s16 samples for 4 channels");
    await refuses({ data, format: "s16-planar", sampleRate, numberOfChannels: 4 }, "12 bytes are not a whole number of s16-planar samples for 4 channels");
    await refuses({ data: [data, data], format: "s16", sampleRate, numberOfChannels: 1 }, "There are 2 arrays for 1 channels");
    await refuses({ data: [data, new Uint8Array(2)], format: "s16", sampleRate }, "14 bytes are not a whole number of s16 samples for 2 channels");
    await refuses({ format: null, sampleRate, numberOfChannels: 1, allocationSize: () => 0, copyTo: () => {} }, "The AudioData is closed, or its format is unknown");
    assert.throws(() => encoder.addAudioTrack({ codec: "aac", sampleRate, numberOfChannels: 2, bitrate: 0 }), { message: "bitrate must be from 1 to 100000000, not 0" });
    assert.throws(() => encoder.addAudioTrack({ codec: "opus", sampleRate, numberOfChannels: 9, bitrate: 64000 }), { message: "numberOfChannels must be from 1 to 8, not 9" });
    // None of that has changed anything.
    await encoder.addAudio(stereo);
    const message = "A video can have audio from addAudio or from addAudioChunk, but not from both";
    assert.throws(() => encoder.addAudioChunk(data), { message });
    assert.throws(() => encoder.addAudioTrack({ codec: "aac", sampleRate, numberOfChannels: 2 }), { message: "There is already an audio track" });
    await add(frames[0]);
    assert.ok(audioTrack(await encoder.finalize()).samples.length > 40);
    encoder.delete();

    const other = await open();
    other.encoder.addAudioTrack({ codec: "aac", sampleRate, numberOfChannels: 2, bitrate: 64000 });
    other.encoder.addAudioChunk(data);
    await assert.rejects(async () => other.encoder.addAudio(stereo), { message });
    other.encoder.delete();
  });
}

test("a fragmented file needs to know its audio before the second group", async () => {
  const open = () => OPEN.sync({ groupOfPictures: 2, onData: () => {} });
  const { encoder, add } = await open();
  for (const frame of frames.slice(0, 3)) add(frame);
  assert.throws(() => encoder.addAudio(stereo), { message: "Add the audio track before the second group of pictures when using onData" });
  encoder.delete();
  const chunks = await open();
  chunks.encoder.addAudioTrack({ codec: "aac", sampleRate: RATE, numberOfChannels: 2 });
  for (const frame of frames.slice(0, 3)) chunks.add(frame);
  assert.throws(() => chunks.encoder.addAudio(stereo), { message: "With onData, addAudioTrack needs a bitrate for addAudio, and none for addAudioChunk" });
  chunks.encoder.delete();
  const declared = await open();
  declared.encoder.addAudioTrack({ codec: "aac", sampleRate: RATE, numberOfChannels: 2, bitrate: 96000 });
  for (const frame of frames.slice(0, 3)) declared.add(frame);
  declared.encoder.addAudio(stereo);
  declared.encoder.finalize();
  declared.encoder.delete();
});

test("finalize can be called again", async () => {
  const expected = packetsOf(await encode([stereo], { count: 1 }));
  const { encoder, add } = await OPEN.sync();
  encoder.addAudio(stereo);
  assert.throws(() => encoder.finalize(), { message: "No frames were added" });
  add(frames[0]);
  assert.deepEqual(packetsOf(encoder.finalize()), expected);
  encoder.delete();

  const pieces = [];
  let fails = true;
  const streamed = await OPEN.sync({
    onData: piece => {
      if (fails) throw new Error("The disk is full");
      pieces.push(piece);
    },
  });
  streamed.add(frames[0]);
  streamed.encoder.addAudio(stereo);
  assert.throws(() => streamed.encoder.finalize(), { message: "The disk is full" });
  fails = false;
  streamed.encoder.finalize(); // What was given to onData is gone, but nothing else breaks.
  streamed.encoder.delete();
});

test("with onData, sound comes with its pictures", async () => {
  const files = [];
  for (const open of Object.values(OPEN)) {
    const pieces = [];
    const { encoder, add } = await open({ groupOfPictures: 10, onData: piece => pieces.push(piece) });
    encoder.addAudioTrack({ codec: "aac", sampleRate: RATE, numberOfChannels: 2, bitrate: 128000 });
    await encoder.addAudio(stereo);
    for (const frame of frames) await add(frame);
    await encoder.finalize();
    encoder.delete();
    files.push(Buffer.concat(pieces));
    const header = pieces[0];
    const seconds = pieces.slice(1).map(piece => audioTrack(new Uint8Array(Buffer.concat([header, piece]))).samples.reduce((sum, { duration }) => sum + duration, 0) / RATE);
    assert.equal(seconds.length, 3);
    // A third of a second in each, and the delay of the encoder in the last.
    seconds.forEach((length, i) => assert.ok(Math.abs(length - 1 / 3) < (i === 2 ? 0.08 : 0.03), `${seconds.join()} seconds of sound`));
  }
  assert.ok(files[0].equals(files[1]), "The worker makes another file");
});

test("a worker encoder can be deleted while it encodes sound", async () => {
  const { encoder } = await OPEN.worker();
  const pending = encoder.addAudio({ data: new Float32Array(RATE * 120), sampleRate: RATE, numberOfChannels: 1 });
  encoder.delete();
  await assert.rejects(pending, { message: "The encoder was deleted" });
});

test("the samples may be overwritten as soon as addAudio returns", async () => {
  const expected = packetsOf(await encode([stereo], { count: 1 }));
  const { encoder, add } = await OPEN.worker();
  const data = [left.slice(), right.slice()];
  const done = encoder.addAudio({ data, sampleRate: RATE });
  data.forEach(channel => channel.fill(1));
  await done;
  await add(frames[0]);
  assert.deepEqual(packetsOf(await encoder.finalize()), expected);
  encoder.delete();
});
