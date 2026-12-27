// Plain TypeScript consumers, without a bundler. The compiled programs also run in Node.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { packageRoot, repository } from "../support/package.mjs";

const compiler = join(repository, "node_modules", "typescript", "bin", "tsc");
const run = (...args) => spawnSync(process.execPath, args, { encoding: "utf8" });
const version = run(compiler, "--version").stdout.trim();

const root = mkdtempSync(join(tmpdir(), "hme-types-"));
after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
cpSync(join(import.meta.dirname, "types"), root, { recursive: true });
cpSync(packageRoot, join(root, "node_modules", "h264-mp4-encoder"), { recursive: true });
writeFileSync(join(root, "package.json"), '{ "private": true }\n');

const CASES = {
  "moduleResolution bundler": { files: ["esm.mts"], module: "esnext", moduleResolution: "bundler" },
  "moduleResolution bundler, without the DOM library": { files: ["esm.mts"], module: "esnext", moduleResolution: "bundler", lib: ["es2022"] },
  "module node16, ES module": { files: ["esm.mts"], module: "node16", moduleResolution: "node16", runs: "esm.mjs" },
  "module node16, CommonJS": { files: ["cjs.cts"], module: "node16", moduleResolution: "node16", runs: "cjs.cjs" },
  "module nodenext, both": { files: ["esm.mts", "cjs.cts"], module: "nodenext", moduleResolution: "nodenext", runs: "esm.mjs" },
};

for (const [name, { files, runs, ...options }] of Object.entries(CASES)) {
  test(`${version}, ${name}`, () => {
    const config = join(root, `tsconfig.${Object.keys(CASES).indexOf(name)}.json`);
    const outDir = join(root, "node_modules", ".out", String(Object.keys(CASES).indexOf(name)));
    writeFileSync(config, JSON.stringify({ files, compilerOptions: { target: "es2022", lib: ["es2022", "dom"], types: [], strict: true, skipLibCheck: false, noUncheckedSideEffectImports: true, noEmitOnError: true, rootDir: ".", outDir, ...options } }));
    const { status, stdout, stderr } = run(compiler, "--project", config);
    assert.equal(stdout + stderr, "");
    assert.equal(status, 0);
    if (runs) {
      const program = run(join(outDir, runs));
      assert.deepEqual([program.stdout.trim(), program.stderr, program.status], ["ok", "", 0]);
    }
  });
}
