// The worker encoder and its threads share no memory, so the only thing that can race is the order in
// which their messages arrive. Here, each message takes a random time, and the video must not change.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { pattern } from "../support/frames.mjs";
import { readTracks } from "../support/mp4.mjs";
import { HME, resolveUrl } from "../support/package.mjs";
import { sine } from "../support/sound.mjs";

const RATE = 48000;
const [width, height] = [35, 19];
const frames = Array.from({ length: 24 }, (_, i) => pattern(width, height, i));
const tone = sine(RATE, 440, RATE);

/** Numbers from 0 to 1 that depend only on the seed. */
const createRandom = seed => {
  let state = (seed + 1) * 2654435761 >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 2 ** 32;
  };
};

/** Real workers that get and send their messages late. Each of them still keeps its own order, as ports do. */
const createLateWorkers = random => {
  const running = new Set();
  const lane = deliver => {
    const queue = [];
    const next = () => {
      const wait = random() < 0.5 ? 0 : random() * (random() < 0.1 ? 40 : 4);
      setTimeout(() => {
        deliver(queue.shift());
        if (queue.length) next();
      }, wait);
    };
    return message => { if (queue.push(message) === 1) next(); };
  };
  const spawn = () => {
    const real = new Worker(fileURLToPath(resolveUrl("h264-mp4-encoder/worker")));
    running.add(real);
    const fake = {
      postMessage({ module, ...message }, transfer) {
        // What is transferred must be gone at once, and not only when the message leaves.
        const copy = structuredClone(message, { transfer });
        send(module ? { ...copy, module } : copy);
      },
      terminate() {
        running.delete(real);
        real.terminate();
      },
    };
    const send = lane(message => real.postMessage(message));
    // A browser delivers nothing after terminate, but Node may, and nothing must depend on that.
    real.on("message", lane(data => fake.onmessage({ data })));
    real.on("error", ({ message }) => fake.onerror({ message, preventDefault() {} }));
    return fake;
  };
  return { spawn, running };
};

/** What one user does, in the order of the calls. */
const createPlan = (random, isFragmented) => {
  const settings = {
    width, height, groupOfPictures: 1 + Math.floor(random() * 5), quantizationParameter: 30,
    speed: Math.floor(random() * 11), temporalDenoise: random() < 0.3,
  };
  // With onData, a sound that comes late needs a track that is known from the start.
  const track = !isFragmented && random() < 0.5 ? undefined : { codec: random() < 0.5 ? "aac" : "opus", sampleRate: RATE, numberOfChannels: 1, bitrate: 48000 };
  const steps = [];
  const count = 1 + Math.floor(random() * frames.length);
  let heard = 0;
  for (let i = 0; i < count; ++i) {
    while (random() < 0.3) {
      const length = Math.floor(random() ** 2 * 5000);
      steps.push({ sound: tone.subarray(heard, (heard = Math.min(heard + length, RATE))), waits: random() < 0.5 });
    }
    steps.push({ frame: frames[i], duration: random() < 0.2 ? random() / 10 + 0.01 : undefined, waits: random() < 0.5 });
  }
  if (random() < 0.3) steps.push({ sound: tone.subarray(0, 3000), waits: random() < 0.5 });
  return { settings, track, steps };
};

/** Runs the plan and returns the tracks of the video. `pending` gets every promise that is not waited for. */
const run = async (encoder, { track, steps }, pieces, pending = []) => {
  if (track) encoder.addAudioTrack(track);
  for (const { sound, frame, duration, waits } of steps) {
    const done = sound ? encoder.addAudio({ data: sound, sampleRate: RATE, numberOfChannels: 1 }) : encoder.addFrame({ data: frame, format: "rgba" }, { duration });
    pending.push(done);
    if (waits) await done;
  }
  const file = await encoder.finalize();
  await Promise.all(pending);
  return pieces ? new Uint8Array(Buffer.concat(pieces)) : file;
};

/** The same with the encoder that has no threads. */
const runAlone = async plan => {
  const encoder = Object.assign(await HME.createH264MP4Encoder(), plan.settings);
  encoder.initialize();
  if (plan.track) encoder.addAudioTrack(plan.track);
  for (const { sound, frame, duration } of plan.steps) {
    if (sound) encoder.addAudio({ data: sound, sampleRate: RATE, numberOfChannels: 1 });
    else encoder.addFrame(frame, "rgba", { duration });
  }
  const file = encoder.finalize();
  encoder.delete();
  return file;
};

/** All media, whatever the fragments are. */
const mediaOf = file => readTracks(file).map(({ kind, samples }) => [kind, samples.map(({ data, duration, start, isKey }) => [Buffer.from(data).toString("base64"), duration, start, isKey])]);

/** Rejects instead of waiting forever. */
const settles = (promise, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} never settled`)), 20000); })]).finally(() => clearTimeout(timer));
};

/** Every seed, a few at a time. */
const forSeeds = async (count, check) => {
  let next = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < count) {
      const seed = next++;
      await check(seed, createRandom(seed)).catch(error => { throw new Error(`Seed ${seed}: ${error.message}`, { cause: error }); });
    }
  }));
};

describe("messages that take a random time", () => {
  test("the file is the same", () => forSeeds(60, async (seed, random) => {
    const pieces = seed % 2 ? [] : undefined;
    const plan = createPlan(random, !!pieces);
    const { spawn, running } = createLateWorkers(random);
    const encoder = await settles(HME.createH264MP4WorkerEncoder({
      ...plan.settings, workers: 1 + Math.floor(random() * 4), worker: spawn, onData: pieces && (piece => pieces.push(piece)),
    }), "The encoder");
    const file = await settles(run(encoder, plan, pieces), "The video");
    encoder.delete();
    assert.equal(running.size, 0, "Workers are still running");
    const expected = await runAlone(plan);
    if (pieces) assert.deepEqual(mediaOf(file).filter(([, samples]) => samples.length), mediaOf(expected));
    else assert.deepEqual(file, expected);
  }));

  test("nothing hangs or fails twice if the encoder is deleted, or onData throws, at any time", () => forSeeds(60, async (seed, random) => {
    const isDeleted = seed % 2 === 0;
    const plan = createPlan(random, !isDeleted);
    const { spawn, running } = createLateWorkers(random);
    let calls = 0;
    const failsAt = Math.floor(random() * 4);
    const pieces = isDeleted ? undefined : [];
    const encoder = await settles(HME.createH264MP4WorkerEncoder({
      ...plan.settings, workers: 1 + Math.floor(random() * 3), worker: spawn,
      onData: pieces && (() => { if (calls++ === failsAt) throw new Error("The disk is full"); }),
    }), "The encoder");
    const pending = [];
    const messages = new Set();
    const note = error => messages.add(error.message);
    const video = run(encoder, plan, pieces, pending).then(() => messages.add("finished"), note);
    if (isDeleted) setTimeout(() => encoder.delete(), random() * 60);
    await settles(video, "The video");
    await settles(Promise.allSettled(pending), "A frame or sound");
    encoder.delete();
    assert.equal(running.size, 0, "Workers are still running");
    const allowed = isDeleted ? ["finished", "The encoder was deleted"] : ["finished", "The disk is full"];
    assert.ok([...messages].every(message => allowed.includes(message)), [...messages].join());
    if (!isDeleted && calls > failsAt) assert.deepEqual([...messages], ["The disk is full"]);
    await assert.rejects(encoder.addFrame({ data: frames[0], format: "rgba" }));
  }));
});
