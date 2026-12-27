// Starts the browsers. Chrome and Edge are the installed ones; Firefox and WebKit are Playwright's
// own builds, from `npx playwright-core install firefox webkit` (PLAYWRIGHT_BROWSERS_PATH works).
// With HME_TEST_NO_GPU=1, all but WebKit do as on a machine without a graphics card.
import { existsSync } from "node:fs";
import { chromium, firefox, webkit } from "playwright-core";

const hasNoGpu = Boolean(process.env.HME_TEST_NO_GPU);
const args = hasNoGpu ? ["--disable-gpu"] : [];
const LAUNCH = {
  chrome: () => chromium.launch({ channel: "chrome", args }),
  edge: () => chromium.launch({ channel: "msedge", args }),
  firefox: () => firefox.launch({ firefoxUserPrefs: hasNoGpu ? { "webgl.disabled": true } : {} }),
  webkit: () => webkit.launch(),
};

/** Whether the browser draws without a graphics card, as on the machines that run GitHub's workflows. */
export async function drawsInSoftware(browser) {
  const page = await browser.newPage();
  try {
    return await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      return !gl || /swiftshader|llvmpipe|software|basic render/i.test(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    });
  } finally {
    await page.close();
  }
}

/** The browser, or a string that says why there is none. */
export async function launch(name) {
  const engine = { firefox, webkit }[name];
  if (engine && !existsSync(engine.executablePath())) return `${name} is not installed. Run \`npx playwright-core install ${name}\`.`;
  try {
    return await LAUNCH[name]();
  } catch (error) {
    if (/is not found at|distribution .* not found/i.test(error.message)) return `${name} is not installed`;
    throw error;
  }
}
