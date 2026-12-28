// Runs the C tests: native/test/kernels.c compares every SIMD kernel with the plain C it replaces,
// and native/test/stress.c and audio.c look for overflows and uninitialized reads in the whole library.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { repository } from "../support/package.mjs";

const RUN = `
  const { WASI } = require("node:wasi");
  const wasi = new WASI({ version: "preview1", args: ["test"], returnOnExit: true });
  WebAssembly.instantiate(require("node:fs").readFileSync(process.argv[1]), wasi.getImportObject())
    .then(({ instance }) => { process.exitCode = wasi.start(instance); });
`;

const run = name => {
  const wasm = join(repository, "build", `${name}.wasm`);
  assert.ok(existsSync(wasm), `There is no build/${name}.wasm. Run \`npm run build:native\` first.`);
  const { status, stdout, stderr } = spawnSync(process.execPath, ["--no-warnings", "-e", RUN, wasm], { encoding: "utf8" });
  assert.equal(stderr, "");
  assert.equal(status, 0, stdout);
  return stdout;
};

test("SIMD kernels match plain C", () => assert.equal(run("kernels"), "all kernels match\n"));
test("hostile sizes, pixels and allocation failures", () => assert.equal(run("stress"), "stress passed\n"));
test("hostile sounds and allocation failures", () => assert.equal(run("audio"), "audio passed\n"));
