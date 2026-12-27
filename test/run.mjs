// Runs test suites against the package as npm would publish it.
//   node test/run.mjs node|browser|bundlers... [part of a file name...]
// The files are copied first, so a build that runs at the same time cannot disturb the tests.
import { spawnSync } from "node:child_process";
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createSnapshot } from "./support/package.mjs";

const SUITES = ["node", "browser", "bundlers"];
/** Test files that run at the same time. Some of them start several threads or a browser. */
const CONCURRENCY = 4;

const names = process.argv.slice(2);
const suites = names.filter(name => SUITES.includes(name));
const filters = names.filter(name => !SUITES.includes(name));
const files = suites.flatMap(suite => {
  const directory = join(import.meta.dirname, suite);
  return readdirSync(directory)
    .filter(name => name.endsWith(".test.mjs") && (!filters.length || filters.some(filter => name.includes(filter))))
    .map(name => join(directory, name));
});
if (!files.length) throw new Error(`No test files match: ${names.join(" ")}`);

const snapshot = createSnapshot();
try {
  // A test that fails may leave workers behind, which would keep its process alive forever.
  const { status } = spawnSync(process.execPath, ["--test", "--test-force-exit", `--test-concurrency=${CONCURRENCY}`, ...files], {
    stdio: "inherit",
    env: { ...process.env, HME_SNAPSHOT: snapshot },
  });
  process.exitCode = status ?? 1;
} finally {
  rmSync(snapshot, { recursive: true, force: true, maxRetries: 5 });
}
