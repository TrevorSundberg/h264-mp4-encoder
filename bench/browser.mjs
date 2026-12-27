// Runs bench/browser.html in a real browser and prints the results as JSON.
//
//   npm run build
//   node bench/browser.mjs --browser chrome --size 1920x1080 --canvas webgl --speed 10
//
// --browser   chrome or msedge (as installed), or chromium, firefox or webkit (from Playwright)
// --size      default 1920x1080
// --canvas    2d (default), memory (2d with willReadFrequently) or webgl
// --speed     0 to 10, default 5
// --repeats   default 3; the result is the median
// --v1        path of version 1's h264-mp4-encoder.web.js, to include it in the comparison
// --headed    open a visible window; the default is headless
//
// Look at environment.softwareRendering in the output: if it is true, the browser drew without the
// GPU, and its canvas results are not typical.
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, firefox, webkit } from "playwright-core";

const { values: options } = parseArgs({
  options: {
    browser: { type: "string", default: "chrome" },
    size: { type: "string", default: "1920x1080" },
    canvas: { type: "string", default: "2d" },
    speed: { type: "string", default: "5" },
    repeats: { type: "string", default: "3" },
    v1: { type: "string" },
    headed: { type: "boolean", default: false },
  },
});
const [width, height] = options.size.split("x").map(Number);

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" };

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, "http://localhost");
  const path = pathname === "/v1.js" && options.v1 ? resolve(options.v1) : normalize(join(root, decodeURIComponent(pathname)));
  try {
    if (pathname !== "/v1.js" && !path.startsWith(root + sep)) throw new Error("Outside of the repository");
    const body = await readFile(path);
    response.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" }).end(body);
  } catch {
    response.writeHead(404).end();
  }
});
await new Promise(done => server.listen(0, "127.0.0.1", done));

let browser;
try {
  const headless = !options.headed;
  if (options.browser === "firefox" || options.browser === "webkit") {
    browser = await { firefox, webkit }[options.browser].launch({ headless });
  } else {
    // The first two keep the GPU in use without a window, and the others prevent throttling behind other windows.
    const args = ["--enable-gpu", "--ignore-gpu-blocklist", "--disable-backgrounding-occluded-windows", "--disable-renderer-backgrounding", "--disable-features=CalculateNativeWinOcclusion"];
    if (process.platform === "win32") args.push("--use-angle=d3d11");
    browser = await chromium.launch({ channel: options.browser === "chromium" ? undefined : options.browser, headless, args });
  }
  const page = await browser.newPage();
  page.on("pageerror", error => console.error(error));
  await page.goto(`http://127.0.0.1:${server.address().port}/bench/browser.html`);
  await page.exposeFunction("reportProgress", text => process.stderr.write(`${text}\n`));
  const result = await page.evaluate(
    settings => benchmark({ ...settings, progress: reportProgress }),
    { width, height, canvas: options.canvas, speed: Number(options.speed), repeats: Number(options.repeats), v1: options.v1 ? "/v1.js" : null },
  );
  console.log(JSON.stringify({ browser: `${options.browser} ${browser.version()}`, headless, ...result }, null, 2));
} finally {
  await browser?.close();
  server.close();
}
