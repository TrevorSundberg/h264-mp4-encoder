import assert from "node:assert/strict";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "acorn";
import webpack from "webpack";
import { packageRoot } from "../support/package.mjs";
import { checkDirectory, createApp, ENTRIES } from "./bundle.mjs";

for (const mode of ["production", "development"]) {
  for (const entry of ENTRIES) {
    test(`webpack ${webpack.version}, ${mode}, ${entry}`, async () => {
      const root = createApp("app", entry);
      const compiler = webpack({ mode, context: root, entry: "./main.js", output: { path: join(root, "dist"), filename: "main.js" } });
      const stats = await new Promise((resolve, reject) => compiler.run((error, result) => (error ? reject(error) : resolve(result))));
      await new Promise(resolve => compiler.close(resolve));
      const { errors, warnings } = stats.toJson({ all: false, errors: true, warnings: true });
      assert.deepEqual([...errors, ...warnings].map(({ message }) => message), []);
      copyFileSync(join(root, "index.html"), join(root, "dist", "index.html"));
      await checkDirectory(join(root, "dist"), entry);
    });
  }
}

test("webpack 4, which version 1 worked with, can read the syntax", () => {
  for (const [file, sourceType] of [["index.mjs", "module"], ["index.js", "script"]]) {
    parse(readFileSync(join(packageRoot, "dist", file), "utf8"), { ecmaVersion: 2019, sourceType });
  }
});
