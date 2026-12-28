// Audio tracks with real AAC and Opus packets (issue #3).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, test } from "node:test";
import { fixture, readAdts, readOgg } from "../support/audio.mjs";
import { decode, decodeAudio, hasFfmpeg, probe, save } from "../support/ffmpeg.mjs";
import { patterns } from "../support/frames.mjs";
import { audioTrack, boxes, videoTrack } from "../support/mp4.mjs";
import { HME } from "../support/package.mjs";

const [width, height] = [64, 48];
const frames = patterns(width, height, 30);
const AAC = { ...readAdts("tone.aac"), file: "tone.aac", track: { codec: "aac", sampleRate: 44100, numberOfChannels: 1 }, box: "mp4a", seconds: 1024 / 44100, timescale: 44100 };
const OPUS = { ...readOgg("tone.opus"), file: "tone.opus", track: { codec: "opus", sampleRate: 48000, numberOfChannels: 2 }, box: "Opus", seconds: 0.02, timescale: 48000 };

/** Both encoders behind one asynchronous interface. */
const OPEN = {
  async sync(settings) {
    const encoder = Object.assign(await HME.createH264MP4Encoder(), { width, height, ...settings });
    encoder.initialize();
    return { encoder, add: data => encoder.addFrameRgba(data) };
  },
  async worker(settings) {
    const encoder = await HME.createH264MP4WorkerEncoder({ width, height, workers: 2, ...settings });
    return { encoder, add: data => encoder.addFrame({ data, format: "rgba" }) };
  },
};

/** Opus in MP4 has to say that players must decode 80 ms before the sound is right again: 4 packets here. */
function checkRoll(file) {
  const groups = [];
  let packets = 0;
  const visit = list => list.forEach(({ type, body, children }) => {
    const view = new DataView(file.buffer, file.byteOffset + body);
    if (type === "sgpd") assert.deepEqual([view.getUint32(0) >>> 24, view.getUint32(8), view.getUint32(12), view.getInt16(16)], [1, 2, 1, -4]);
    if (type === "sbgp") assert.deepEqual([view.getUint32(8), view.getUint32(16)], [1, 1]);
    if (type === "sbgp") packets += view.getUint32(12);
    if (/^s[gb][pg][dp]$/.test(type)) groups.push(type, String.fromCharCode(...file.subarray(body + 4, body + 8)));
    visit(children);
  });
  visit(boxes(file));
  assert.deepEqual(groups.slice(0, 2), ["sgpd", "roll"]);
  assert.ok(groups.includes("sbgp"));
  assert.equal(packets, OPUS.packets.length);
}

function check(file, audio) {
  const track = audioTrack(file);
  assert.equal(track.codec, audio.box);
  assert.equal(track.timescale, audio.timescale);
  assert.deepEqual(track.samples.map(({ data }) => data), audio.packets);
  track.samples.forEach(({ start }, i) => assert.ok(Math.abs(start - i * audio.seconds * audio.timescale) <= 1, `packet ${i} starts at ${start}`));
  assert.equal(videoTrack(file).samples.length, 30);
  if (!hasFfmpeg) return;
  const path = save(file);
  if (audio === OPUS) checkRoll(file);
  const { streams, packets } = probe(path);
  const stream = streams.find(({ codec_type }) => codec_type === "audio");
  assert.equal(stream.codec_name, audio.track.codec);
  assert.equal(Number(stream.sample_rate), audio.track.sampleRate);
  assert.equal(stream.channels, audio.track.numberOfChannels);
  assert.deepEqual(
    packets.filter(({ codec_type }) => codec_type === "audio").map(({ data_hash }) => data_hash),
    audio.packets.map(packet => `MD5:${createHash("md5").update(packet).digest("hex")}`),
  );
  assert.equal(decode(path, width, height).length, 30);
  // It must also sound the same.
  const [actual, expected] = [decodeAudio(path), decodeAudio(fixture(audio.file))];
  const common = Math.min(actual.length, expected.length);
  assert.ok(common > 0.9 * audio.track.numberOfChannels * 2 * audio.track.sampleRate, `${common} bytes of sound`);
  assert.ok(actual.subarray(0, common).equals(expected.subarray(0, common)), "The decoded sound differs");
}

for (const [name, open] of Object.entries(OPEN)) {
  describe(name, () => {
    for (const audio of [AAC, OPUS]) {
      const { codec } = audio.track;
      test(`${codec} with a description`, async () => {
        const { encoder, add } = await open();
        encoder.addAudioTrack({ ...audio.track, description: audio.description });
        for (const packet of audio.packets) encoder.addAudioChunk(packet);
        for (const frame of frames) await add(frame);
        check(await encoder.finalize(), audio);
        encoder.delete();
      });

      test(`${codec} without a description, mixed with frames, as WebCodecs chunks`, async () => {
        const { encoder, add } = await open();
        encoder.addAudioTrack(audio.track);
        let next = 0;
        for (let i = 0; i < 30; ++i) {
          await add(frames[i]);
          for (; next < audio.packets.length && next * audio.seconds < (i + 1) / 30; ++next) {
            const packet = audio.packets[next];
            encoder.addAudioChunk({ byteLength: packet.length, duration: audio.seconds * 1e6, copyTo: target => target.set(packet) });
          }
        }
        for (; next < audio.packets.length; ++next) encoder.addAudioChunk(audio.packets[next], audio.seconds);
        check(await encoder.finalize(), audio);
        encoder.delete();
      });

      test(`${codec} in a fragmented file`, async () => {
        const pieces = [];
        const { encoder, add } = await open({ groupOfPictures: 10, onData: piece => pieces.push(piece) });
        encoder.addAudioTrack({ ...audio.track, description: audio.description });
        let next = 0;
        for (let i = 0; i < 30; ++i) {
          await add(frames[i]);
          for (; next < audio.packets.length && (i === 29 || next * audio.seconds < (i + 1) / 30); ++next) encoder.addAudioChunk(audio.packets[next]);
        }
        await encoder.finalize();
        encoder.delete();
        check(new Uint8Array(Buffer.concat(pieces)), audio);
      });
    }

    test("errors", async () => {
      const { encoder, add } = await open();
      assert.throws(() => encoder.addAudioChunk(new Uint8Array(4)), { message: "Call addAudioTrack before addAudioChunk" });
      assert.throws(() => encoder.addAudioTrack({ codec: "mp3", sampleRate: 48000, numberOfChannels: 2 }), { message: "Unsupported audio codec: mp3" });
      assert.throws(() => encoder.addAudioTrack({ codec: "aac", sampleRate: 12345, numberOfChannels: 2 }), { message: "AAC at 12345 Hz with 2 channels needs a description, or a bitrate for addAudio" });
      for (const numberOfChannels of [0, 7, 9]) {
        assert.throws(() => encoder.addAudioTrack({ codec: "aac", sampleRate: 48000, numberOfChannels }), { message: `AAC at 48000 Hz with ${numberOfChannels} channels needs a description, or a bitrate for addAudio` });
      }
      assert.throws(() => encoder.addAudioTrack({ codec: "opus", sampleRate: 48000, numberOfChannels: 6 }), { message: "Opus with more than 2 channels needs a description, or a bitrate for addAudio" });
      encoder.addAudioTrack(AAC.track); // The failed attempts do not count.
      assert.throws(() => encoder.addAudioTrack(AAC.track), { message: "There is already an audio track" });
      assert.throws(() => encoder.addAudioChunk(AAC.packets[0], -1), { message: "duration must be greater than 0, not -1" });
      await add(frames[0]);
      // Firefox cannot seek in a file with a track that is empty, so there is none.
      assert.equal(audioTrack(await encoder.finalize()), undefined);
      encoder.delete();
    });
  });
}

test("the channel layout that is derived for AAC", async t => {
  if (!hasFfmpeg) return t.skip("ffmpeg and ffprobe are not on the PATH");
  for (const [numberOfChannels, layout] of [[1, "mono"], [2, "stereo"], [6, "5.1"], [8, "7.1"]]) {
    const pieces = []; // Only a fragmented file has a track without samples.
    const { encoder, add } = await OPEN.sync({ onData: piece => pieces.push(piece) });
    encoder.addAudioTrack({ codec: "aac", sampleRate: 44100, numberOfChannels });
    add(frames[0]);
    encoder.finalize();
    encoder.delete();
    const path = save(Buffer.concat(pieces));
    const stream = probe(path).streams.find(({ codec_type }) => codec_type === "audio");
    assert.deepEqual([stream.channels, stream.channel_layout], [numberOfChannels, layout]);
  }
});

test("how long a packet lasts, whatever the browser says", async () => {
  /** What WebKit on Linux says of every packet: the length of all the sound that it was given. */
  const own = 1e6;
  const seconds = async (track, data, chunkDuration, duration) => {
    const { encoder, add } = await OPEN.sync();
    encoder.addAudioTrack({ sampleRate: 48000, numberOfChannels: 2, ...track });
    const packet = Uint8Array.from(data);
    for (let i = 0; i < 2; ++i) encoder.addAudioChunk({ byteLength: packet.length, duration: chunkDuration, copyTo: target => target.set(packet) }, duration);
    add(frames[0]);
    const { samples, timescale } = audioTrack(encoder.finalize());
    encoder.delete();
    return samples[1].start / timescale;
  };
  const near = (actual, wanted, what) => assert.ok(Math.abs(actual - wanted) < 1 / 40000, `${what}: ${actual} instead of ${wanted}`);
  const opus = (kind, count) => [(kind << 3) | count, 3];
  for (const [kind, milliseconds] of [[0, 10], [1, 20], [2, 40], [11, 60], [12, 10], [15, 20], [16, 2.5], [17, 5], [30, 10], [31, 20]]) {
    near(await seconds({ codec: "opus" }, opus(kind, 0), own), milliseconds / 1000, `Opus ${kind}`);
    near(await seconds({ codec: "opus" }, opus(kind, 1), own), (2 * milliseconds) / 1000, `Opus ${kind}, twice`);
    near(await seconds({ codec: "opus" }, opus(kind, 3), own), (3 * milliseconds) / 1000, `Opus ${kind}, 3 times`);
  }
  near(await seconds({ codec: "opus" }, [], own), 0.02, "an empty packet");
  near(await seconds({ codec: "aac" }, [1], own), 1024 / 48000, "AAC");
  near(await seconds({ codec: "aac", description: Uint8Array.of(0x11, 0x90, 0x56, 0xe5, 0) }, [1], own), 1024 / 48000, "AAC with a description");
  near(await seconds({ codec: "aac" }, [1], own, 0.03), 0.03, "a duration that is passed");
  // Twice as many samples, or 960: only the chunk knows.
  for (const [what, description, samples] of [["HE-AAC", [0x2b, 0x11, 0x88], 2048], ["HE-AAC at the rate of its core", [0x13, 0x10], 2048], ["AAC with 960", [0x11, 0x94], 960]]) {
    near(await seconds({ codec: "aac", description: Uint8Array.from(description) }, [1], (samples / 48000) * 1e6), samples / 48000, what);
    near(await seconds({ codec: "aac", description: Uint8Array.from(description) }, [1], null), 1024 / 48000, `${what}, unknown`);
  }
});

test("a late audio track in a fragmented file is refused", async () => {
  const { encoder, add } = await OPEN.sync({ groupOfPictures: 2, onData: () => {} });
  for (const frame of frames.slice(0, 3)) add(frame);
  assert.throws(() => encoder.addAudioTrack(AAC.track), { message: "Add the audio track before the second group of pictures when using onData" });
  encoder.delete();
});
