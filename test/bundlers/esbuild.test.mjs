import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { build, version } from "esbuild";
import { checkDirectory, copyAssets, createApp, ENTRIES } from "./bundle.mjs";

for (const entry of ENTRIES) {
  test(`esbuild ${version}, ${entry}`, async () => {
    const root = createApp("app", entry);
    const { warnings } = await build({
      absWorkingDir: root, entryPoints: ["main.js"], outdir: "dist", bundle: true, minify: true, format: "esm", logLevel: "silent",
    });
    assert.deepEqual(warnings.map(({ text }) => text), []);
    copyAssets(root, entry);
    await checkDirectory(join(root, "dist"), entry);
  });
}
