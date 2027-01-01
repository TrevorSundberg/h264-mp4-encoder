# Browser benchmark

Run `npm ci` and `npm run build` from the repository root. Open `build/bench/browser.html` directly in a browser, choose the canvas and encoder settings, and click **Run**. The page works over `file://`. Keep the tab visible and close other busy applications. The optional version 1 comparison downloads the older library.

## Command line

The driver uses Playwright to run the same page on a local server bound to `127.0.0.1`. It sends progress to standard error and writes the results as JSON to standard output. An invalid setting or an uncaught page error makes the command exit with a nonzero status.

```sh
npm run bench:browser -- --browser chrome --size 1920x1080 --canvas webgl --speed 10
node build/bench/browser_driver.mjs --browser firefox --repeats 5 > results.json
```

| Option | Default | Values |
| --- | --- | --- |
| `--browser` | `chrome` | Installed `chrome` or `msedge`, or Playwright's `chromium`, `firefox` or `webkit` |
| `--size` | `1920x1080` | Width and height in pixels, each from 1 to 8176, such as `1280x720` |
| `--canvas` | `2d` | `2d`, `memory` (2D with `willReadFrequently`) or `webgl` |
| `--speed` | `5` | Encoder speed from 0 to 10 |
| `--repeats` | `3` | Integer from 1 to 2147483647. The benchmark interleaves recording and worker scaling runs and keeps the median run. |
| `--v1` | Off | Path to a local copy of version 1's `h264-mp4-encoder.web.js` for comparison |
| `--headed` | Off | Show the browser window. The default is headless. |

Check `environment.softwareRendering` in the JSON. When this is true, the browser drew without the GPU, which can change canvas timings.

## Source

The build generates the page from `scripts/build/benchmark_page.tower`. Its controls and the command-line driver in `bench/browser_driver.tower` both call `benchmark(options)` in `bench/browser_page.tower`. The WebGL scene uses `bench/scene_shader.tower`.
