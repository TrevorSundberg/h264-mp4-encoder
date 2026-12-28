// The parts of the backend "webgpu" that need no graphics card.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { repository } from "../support/package.mjs";

const { outputFiles } = await build({
  stdin: { contents: 'export * from "./src/webgpu/rate.ts"; export * from "./src/webgpu/shaders.ts";', resolveDir: repository },
  bundle: true, format: "esm", target: "es2022", write: false,
});
const { createPasses, createRateControl, KEY_OFFSET, sizesOf } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}`);

/** A stand-in for the encoder, whose frames take `complexity(i)` bits at a quantizer of 26, and arrive `delay` frames later. */
const simulate = ({ kbps, complexity, frames = 300, frameRate = 30, group = 20, delay = 3, early = false, steps = 6 }) => {
  const control = createRateControl(1920 * 1080, group, delay);
  const quantizers = [];
  const sizes = [];
  let reported = 0;
  for (let i = 0; i < frames; ++i) {
    const isKey = group ? i % group === 0 : i === 0;
    const quantizer = control.next(isKey, typeof kbps === "function" ? kbps(i) : kbps, frameRate);
    quantizers.push(quantizer);
    const used = Math.max(10, quantizer - (isKey ? KEY_OFFSET : 0));
    sizes.push(Math.round(complexity(i) * (isKey ? 6 : 1) * 2 ** ((26 - used) / steps)));
    while (reported < sizes.length - (early ? 0 : delay)) control.done(sizes[reported++]);
  }
  const rate = (from = 0, to = frames) => (sizes.slice(from, to).reduce((sum, size) => sum + size, 0) / (to - from)) * frameRate / 1000;
  return { quantizers, rate };
};

test("the bitrate is met for simple and complex videos, with and without key frames", () => {
  for (const bits of [5000, 50000, 400000]) {
    for (const group of [0, 5, 20, 100]) {
      const { rate, quantizers } = simulate({ kbps: 6000, complexity: () => bits, group });
      if (quantizers.every(quantizer => quantizer > 10)) assert.ok(Math.abs(rate() / 6000 - 1) < 0.05, `${bits} bits, group ${group}: ${rate().toFixed(0)} kbps`);
      else assert.ok(rate() < 6300);
    }
  }
});

test("noise, whose size depends far more on the quantizer, does not make the quality swing", () => {
  for (const steps of [2, 3, 4]) {
    const { rate, quantizers } = simulate({ kbps: 6000, complexity: i => 100000 * (1 + Math.sin(i * 0.8) / 4), steps });
    assert.ok(Math.abs(rate(100) / 6000 - 1) < 0.05, `${steps} steps: ${rate(100).toFixed(0)} kbps`);
    const settled = quantizers.slice(100);
    assert.ok(Math.max(...settled) - Math.min(...settled) <= 4, `${steps} steps: ${settled.join(" ")}`);
  }
});

test("a new target counts at once", () => {
  const { rate } = simulate({ kbps: i => (i < 160 ? 2000 : 8000), complexity: () => 100000, frames: 320 });
  assert.ok(Math.abs(rate(180) / 8000 - 1) < 0.05, `${rate(180)} kbps`);
});

test("a sudden change of the content is made up for, without ruining the quality", () => {
  const [simple, complex] = [20000, 300000];
  const steady = simulate({ kbps: 4000, complexity: () => complex }).quantizers.at(-1);
  const { rate, quantizers } = simulate({ kbps: 4000, complexity: i => (i < 150 ? simple : complex), frames: 480 });
  assert.ok(Math.abs(rate() / 4000 - 1) < 0.05, `${rate()} kbps`);
  assert.ok(rate(150, 180) < 10000, `${rate(150, 180)} kbps in the first second`);
  assert.ok(Math.max(...quantizers) <= steady + 8, `${Math.max(...quantizers)} instead of ${steady}`);
});

test("the quality returns slowly, and stays within the limits", () => {
  for (const complexity of [() => 1, () => 1e9, i => (i % 50 < 25 ? 1000 : 1e6)]) {
    const { quantizers } = simulate({ kbps: 3000, complexity });
    quantizers.forEach((quantizer, i) => {
      assert.ok(Number.isInteger(quantizer) && quantizer >= 10 && quantizer <= 51);
      if (i) assert.ok(quantizer - quantizers[i - 1] >= -3);
    });
  }
});

test("sizes that arrive early change nothing, so the file does not depend on the speed of the GPU", () => {
  const settings = { kbps: 5000, complexity: i => 60000 + (i % 7) * 9000 };
  assert.deepEqual(simulate({ ...settings, early: true }).quantizers, simulate(settings).quantizers);
});

test("no size up to 8K needs more workgroups than WebGPU allows", () => {
  for (const [width, height] of [[1, 1], [2, 2], [8176, 2], [2, 8176], [8175, 1], [1, 8175], [3840, 2160], [7680, 4320], [4320, 7680]]) {
    for (const [name, { groups }] of Object.entries(createPasses(width, height, "bt709"))) {
      for (const count of groups) assert.ok(count >= 1 && count <= 65535, `${name} at ${width}x${height}: ${count}`);
    }
  }
});

test("an odd size differs from the even one only in how RGB is read", () => {
  for (const [width, height] of [[1, 1], [17, 33], [15, 64], [64, 17], [1919, 1079]]) {
    const even = [width + (width % 2), height + (height % 2)];
    assert.deepEqual(sizesOf(width, height), sizesOf(...even));
    const [odd, wanted] = [[width, height], even].map(size => createPasses(...size, "bt709"));
    for (const [name, pass] of Object.entries(odd)) {
      const isReader = pass.bindings.includes("texture");
      assert.equal(isReader, ["convert", "swapped"].includes(name));
      assert.deepEqual(isReader ? { ...pass, code: "" } : pass, isReader ? { ...wanted[name], code: "" } : wanted[name], `${name} at ${width}x${height}`);
    }
  }
});
