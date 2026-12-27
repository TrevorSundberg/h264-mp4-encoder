import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { nodeResolve } from "@rollup/plugin-node-resolve";
import { rollup, VERSION } from "rollup";
import { checkDirectory, copyAssets, createApp, ENTRIES } from "./bundle.mjs";

test(`Rollup ${VERSION}, formats that allow only one file`, async () => {
  for (const entry of ENTRIES.filter(entry => !entry.endsWith("/slim"))) {
    const root = createApp("app", entry);
    const bundle = await rollup({ input: join(root, "main.js"), plugins: [nodeResolve({ browser: true })] });
    await bundle.write({ file: join(root, "dist", "main.js"), format: "iife", name: "app" });
    await bundle.close();
    copyAssets(root, entry);
    await checkDirectory(join(root, "dist"), entry);
  }
});

for (const entry of ENTRIES) {
  test(`Rollup ${VERSION}, ${entry}`, async () => {
    const root = createApp("app", entry);
    const messages = [];
    const bundle = await rollup({ input: join(root, "main.js"), plugins: [nodeResolve({ browser: true })], onwarn: ({ message }) => messages.push(message) });
    await bundle.write({ dir: join(root, "dist"), format: "es" });
    await bundle.close();
    assert.deepEqual(messages, []);
    copyAssets(root, entry);
    await checkDirectory(join(root, "dist"), entry);
  });
}
