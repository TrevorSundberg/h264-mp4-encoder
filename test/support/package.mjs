// The package under test: a copy of exactly the files that npm would publish, installed in the
// node_modules of an empty project.
import { execSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const repository = resolve(import.meta.dirname, "..", "..");
const NAME = "h264-mp4-encoder";

export function createSnapshot() {
  if (!existsSync(join(repository, "dist", "index.mjs"))) throw new Error("There is no dist directory. Run `npm run build` first.");
  const [{ files }] = JSON.parse(execSync("npm pack --dry-run --json --ignore-scripts", { cwd: repository, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }));
  const project = mkdtempSync(join(tmpdir(), "hme-test-"));
  for (const { path } of files) {
    const target = join(project, "node_modules", NAME, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repository, path), target);
  }
  writeFileSync(join(project, "package.json"), '{ "private": true }\n');
  // Resolves names from inside the project, through the package's own "exports".
  writeFileSync(
    join(project, "consumer.mjs"),
    'import { createRequire } from "node:module";\nexport const load = name => import(name);\nexport const require = createRequire(import.meta.url);\nexport const resolve = name => import.meta.resolve(name);\n',
  );
  return project;
}

/** The project directory. test/run.mjs shares one between all test files. */
export const project = process.env.HME_SNAPSHOT ?? createSnapshot();
if (!process.env.HME_SNAPSHOT) process.on("exit", () => rmSync(project, { recursive: true, force: true }));

export const packageRoot = join(project, "node_modules", NAME);
const consumer = await import(pathToFileURL(join(project, "consumer.mjs")).href);
export const { load, require, resolve: resolveUrl } = consumer;

/** The ES module, which most tests use. */
export const HME = await load(NAME);
