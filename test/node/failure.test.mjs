// Whatever goes wrong in the worker encoder, every promise settles and Node can exit.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { patterns } from "../support/frames.mjs";
import { HME, project } from "../support/package.mjs";

const [width, height] = [128, 96];
const frames = patterns(width, height, 40).map(data => ({ data, format: "rgba" }));
const open = settings => HME.createH264MP4WorkerEncoder({ width, height, workers: 2, groupOfPictures: 5, ...settings });

/** Fails, instead of waiting forever, if the promise does not settle. */
const settles = async promise => {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("The promise never settled")), 30000); });
  try {
    return await Promise.race([promise, late]);
  } finally {
    clearTimeout(timer);
  }
};

test("a throwing onData rejects addFrame and finalize", async () => {
  const encoder = await open({ onData: () => { throw new Error("disk full"); } });
  const results = await settles(Promise.allSettled([...frames.map(frame => encoder.addFrame(frame)), encoder.finalize()]));
  assert.deepEqual([results.at(-1).status, results.at(-1).reason?.message], ["rejected", "disk full"]);
  await assert.rejects(settles(encoder.addFrame(frames[0])), { message: "disk full" });
  await assert.rejects(settles(encoder.finalize()), { message: "disk full" });
  encoder.delete();
});

test("onData that throws only for the last piece rejects finalize", async () => {
  let pieces = 0;
  const encoder = await open({ onData: () => { if (++pieces === 9) throw new Error("late"); } });
  for (const frame of frames) await encoder.addFrame(frame);
  await assert.rejects(settles(encoder.finalize()), { message: "late" });
  encoder.delete();
});

test("a bad frame among good ones rejects alone", async () => {
  const encoder = await open();
  const results = await settles(Promise.allSettled([
    encoder.addFrame(frames[0]), encoder.addFrame({ data: new Uint8Array(3), format: "rgba" }), encoder.addFrame(null), encoder.addFrame(frames[1]),
  ]));
  assert.deepEqual(results.map(({ status }) => status), ["fulfilled", "rejected", "rejected", "fulfilled"]);
  assert.ok((await settles(encoder.finalize())).length);
  encoder.delete();
});

test("delete halfway rejects everything that is pending", async () => {
  const encoder = await open({ maxQueuedFrames: 2 });
  const pending = frames.map(frame => encoder.addFrame(frame));
  const finalized = encoder.finalize();
  encoder.delete();
  const results = await settles(Promise.allSettled([...pending, finalized]));
  assert.equal(results.at(-1).reason?.message, "The encoder was deleted");
  assert.ok(results.filter(({ reason }) => reason?.message === "The encoder was deleted").length > 30);
});

test("a nonsensical maxQueuedFrames is refused, or at least never hangs", async () => {
  for (const maxQueuedFrames of [NaN, "many", -1, 0]) {
    let encoder;
    try {
      encoder = await open({ maxQueuedFrames });
    } catch (error) {
      assert.match(error.message, /maxQueuedFrames/);
      continue;
    }
    try {
      await settles(encoder.addFrame(frames[0]));
    } finally {
      encoder.delete();
    }
  }
});

test("finalize with a bad frameRate can be corrected, as in the synchronous encoder", async () => {
  const encoder = await open();
  await encoder.addFrame(frames[0]);
  encoder.frameRate = NaN;
  await assert.rejects(settles(encoder.finalize()), { message: "frameRate must be greater than 0, not NaN" });
  encoder.frameRate = 30;
  assert.ok((await settles(encoder.finalize())).length);
  encoder.delete();
});

test("a size beyond the largest H.264 level", async () => {
  const message = "Cannot create a 8176x8176 encoder: too large, or out of memory";
  const encoder = Object.assign(await HME.createH264MP4Encoder(), { width: 8176, height: 8176 });
  assert.throws(() => encoder.initialize(), { message });
  encoder.delete();
  await assert.rejects(settles(open({ width: 8176, height: 8176 })), { message });
});

/** Runs a script in its own process, which must end by itself. */
const run = script => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import { load } from ${JSON.stringify(pathToFileURL(join(project, "consumer.mjs")).href)};
    const HME = await load("h264-mp4-encoder");
    const frame = { data: new Uint8Array(128 * 96 * 4), format: "rgba" };
    ${script}`], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", data => { output += data; });
  child.stderr.on("data", data => { output += data; });
  const timer = setTimeout(() => { child.kill(); reject(new Error(`The process did not exit. Output: ${output}`)); }, 60000);
  child.on("exit", code => { clearTimeout(timer); resolve({ code, output: output.trim() }); });
});

test("Node exits after finalize, without delete", async () => {
  assert.deepEqual(await run(`
    const encoder = await HME.createH264MP4WorkerEncoder({ width: 128, height: 96, workers: 3 });
    await encoder.addFrame(frame);
    console.log((await encoder.finalize()).length > 0);
  `), { code: 0, output: "true" });
});

test("Node exits after delete halfway", async () => {
  assert.deepEqual(await run(`
    const encoder = await HME.createH264MP4WorkerEncoder({ width: 128, height: 96, workers: 3 });
    const pending = Array.from({ length: 50 }, () => encoder.addFrame(frame).catch(() => {}));
    encoder.delete();
    await Promise.all(pending);
    console.log("done");
  `), { code: 0, output: "done" });
});

test("Node exits after a failure, without delete", async () => {
  assert.deepEqual(await run(`
    const encoder = await HME.createH264MP4WorkerEncoder({ width: 128, height: 96, workers: 3, groupOfPictures: 1, onData() { throw new Error("disk full"); } });
    try {
      for (let i = 0; i < 50; ++i) await encoder.addFrame(frame);
      await encoder.finalize();
    } catch (error) { console.log(error.message); }
  `), { code: 0, output: "disk full" });
});
