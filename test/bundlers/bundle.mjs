// Shared by the bundler tests: a fresh copy of the app, and Chrome to run what comes out.
import assert from "node:assert/strict";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { launch } from "../support/browsers.mjs";
import { packageRoot } from "../support/package.mjs";
import { serve } from "../support/server.mjs";

/** The last one stands for an app that also imports the backend "webgpu". */
export const ENTRIES = ["h264-mp4-encoder", "h264-mp4-encoder/slim", "h264-mp4-encoder/webgpu"];
const created = [];

/** A project with `source` (a directory here) and the package in its node_modules, not linked. */
export function createApp(source, entry = "h264-mp4-encoder") {
  // Not inside the repository, so nothing resolves from there by accident.
  // Vite wants the real path, but the one of temporary files is a link on macOS and shortened on Windows.
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "hme-app-")));
  created.push(directory);
  cpSync(join(import.meta.dirname, source), directory, { recursive: true });
  cpSync(packageRoot, join(directory, "node_modules", "h264-mp4-encoder"), { recursive: true });
  writeFileSync(join(directory, "package.json"), '{ "private": true, "type": "module" }\n');
  if (existsSync(join(directory, "main.js"))) {
    const source = readFileSync(join(directory, "main.js"), "utf8");
    writeFileSync(join(directory, "main.js"), entry.endsWith("/webgpu") ? `import "${entry}";\n${source}` : source.replace('"h264-mp4-encoder"', JSON.stringify(entry)));
  }
  return directory;
}

/** What Chrome itself says about looking for a graphics card where there is none. */
const NO_GPU = /^No available adapters\.|^Failed to create WebGPU Context Provider/;

const browser = await launch("chrome");
if (typeof browser === "string") throw new Error(browser);
after(async () => {
  await browser.close();
  for (const directory of created) rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
});

/**
 * Completes the output of the bundlers that do not know `new URL("./simd.wasm", import.meta.url)`
 * as an asset: esbuild and Rollup leave it as it is, so an app that uses slim copies the file.
 */
export function copyAssets(root, entry) {
  copyFileSync(join(root, "index.html"), join(root, "dist", "index.html"));
  if (entry.endsWith("/slim")) copyFileSync(join(packageRoot, "dist", "simd.wasm"), join(root, "dist", "simd.wasm"));
}

/** Opens the app, which must encode the same file twice without printing a single warning. */
export async function checkUrl(url, entry) {
  const page = await browser.newPage();
  const messages = [];
  let separate = false;
  page.on("request", request => { separate ||= new URL(request.url()).pathname.endsWith(".wasm"); });
  page.on("pageerror", error => messages.push(String(error)));
  page.on("console", message => ["error", "warning"].includes(message.type()) && !NO_GPU.test(message.text()) && messages.push(message.text()));
  page.on("response", response => response.status() >= 400 && messages.push(`${response.status()} ${response.url()}`));
  try {
    await page.goto(url);
    const result = await (await page.waitForFunction(() => window.result, undefined, { timeout: 120000 })).jsonValue();
    assert.equal(result.error, undefined, `${result.error} ${messages.join(" ")}`);
    assert.ok(result.same && result.sync > 1000 && result.sync === result.worker, JSON.stringify(result));
    if (result.shaders !== undefined) assert.match(String(result.shaders), entry.endsWith("/webgpu") ? /^\d{4,}$/ : /is a separate file/);
    assert.deepEqual(messages, []);
    assert.equal(separate, entry.endsWith("/slim"), "Only slim loads the WebAssembly as a file of its own");
  } finally {
    await page.close();
  }
}

export async function checkDirectory(directory, entry) {
  const scripts = readdirSync(directory, { recursive: true }).filter(name => name.endsWith(".js")).map(name => readFileSync(join(directory, name), "utf8"));
  assert.equal(scripts.some(text => text.includes("NO_VECTOR")), entry.endsWith("/webgpu"), "Only apps that import it get the code of the backend \"webgpu\"");
  const server = await serve({ "/": directory });
  try {
    await checkUrl(`${server.origin}/index.html`, entry);
  } finally {
    server.close();
  }
}
