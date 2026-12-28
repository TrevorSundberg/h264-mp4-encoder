// Builds everything the npm package contains:
//   dist/index.mjs, dist/index.js     the library with the WebAssembly embedded (ESM, CommonJS)
//   dist/slim.mjs                     the same, loading simd.wasm as a separate file
//   dist/h264-mp4-encoder.min.js      for <script>, defines the global HME
//   dist/h264-mp4-encoder.webgpu.min.js, dist/webgpu.d.ts
//                                     the backend "webgpu", for import, require and <script>
//   dist/worker.js                    the worker script, only for pages that forbid blob: workers
//   dist/simd.wasm, dist/scalar.wasm
//   dist/index.d.ts, dist/index.d.mts
//   embuild/dist/*                    the file names of version 1, so that old URLs keep working
// It also puts a copy of the demo page in build/demo.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { buildNative } from "./build-native.mjs";
import { readText, root } from "./toolchain.mjs";

const { version } = JSON.parse(readText("package.json"));
const banner = { js: `/*! h264-mp4-encoder ${version} | MIT License | https://github.com/TrevorSundberg/h264-mp4-encoder | Contains code listed in THIRD_PARTY_LICENSES.md there */` };
const dist = join(root, "dist");
const legacy = join(root, "embuild", "dist");

await buildNative({ cli: process.argv.includes("--cli") });
for (const directory of [dist, legacy]) {
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
}

// The oldest browsers with both WebAssembly SIMD and DecompressionStream.
const common = { bundle: true, absWorkingDir: root, target: ["es2022", "chrome91", "firefox113", "safari16.4", "node20"], logLevel: "warning", legalComments: "none", define: { VERSION: JSON.stringify(version) } };
const wasm = gzipSync(readFileSync(join(root, "build", "simd.wasm")), { level: 9 }).toString("base64");

/**
 * The text of a shader without comments and without the spaces that separate nothing. Those next to a value that
 * is filled in stay, as do those between two operators: "a - -b" is not "a--b". So do the lines of GLSL's "#".
 */
const shortenShader = text => {
  const lines = text.replaceAll("\r", "").replace(/(^|\s)\/\/.*$/gm, "").replace(/\s*\n\s*/g, "\n");
  const spaces = lines.includes("#") ? /[ \t]+/g : /\s+/g;
  return lines.replace(spaces, (space, at) => {
    const [before, after] = [lines[at - 1], lines[at + space.length]];
    if (!before || !after) return space;
    const isNeeded = /[\w#.]/.test(before) ? /[\w#.]/.test(after) : /[-+*/%&|^!<>=]/.test(before) && /[-+*/%&|^!<>=]/.test(after);
    return isNeeded ? space : "";
  });
};

/** Shortens the templates with several lines in the source of a module, which are its shaders. */
const shortenShaders = source => {
  const token = /\/\/.*|\/\*[^]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^]/y;
  const text = /(?:\\[^]|\$(?!\{)|[^`\\$])*/y;
  let at = 0;
  const read = pattern => {
    pattern.lastIndex = at;
    const [found] = pattern.exec(source);
    at += found.length;
    return found;
  };
  const readTemplate = () => {
    const [texts, values] = [[read(text)], []];
    while (source.startsWith("${", at)) {
      at += 2;
      values.push(readCode());
      texts.push(read(text));
    }
    ++at;
    const isShader = texts.some(part => part.includes("\n"));
    return `\`${texts.map((part, i) => (isShader ? shortenShader(part) : part) + (i < values.length ? `\${${values[i]}}` : "")).join("")}\``;
  };
  /** Until the end of the file or of a value in a template. */
  const readCode = () => {
    let [code, depth] = ["", 0];
    while (at < source.length) {
      const found = read(token);
      if (found === "}" && --depth < 0) break;
      if (found === "{") ++depth;
      code += found === "`" ? readTemplate() : found;
    }
    return code;
  };
  return readCode();
};

/** Shaders are text, which esbuild does not shorten. */
const shaderPlugin = {
  name: "shaders",
  setup(build) {
    build.onLoad({ filter: /[\\/](webgpu[\\/]shaders|webgl|converters)\.ts$/ }, ({ path }) => ({ contents: shortenShaders(readFileSync(path, "utf8")), loader: "ts" }));
  },
};

const worker = await build({ ...common, entryPoints: ["src/worker.ts"], format: "iife", minify: true, write: false, plugins: [shaderPlugin, wasmPlugin(`export default "";`)] });
const workerScript = worker.outputFiles[0].text;

/** Supplies the two imports that are not files: the WebAssembly and the worker script. */
function wasmPlugin(contents) {
  return {
    name: "embed",
    setup(build) {
      build.onResolve({ filter: /\.wasm$/ }, () => ({ path: "simd", namespace: "wasm" }));
      build.onLoad({ filter: /.*/, namespace: "wasm" }, () => ({ contents }));
      build.onResolve({ filter: /^virtual:worker$/ }, () => ({ path: "worker", namespace: "worker" }));
      build.onLoad({ filter: /.*/, namespace: "worker" }, () => ({ contents: workerScript, loader: "text" }));
    },
  };
}

const embedded = [shaderPlugin, wasmPlugin(`export default ${JSON.stringify(wasm)};`)];
// This exact expression is what Vite, webpack, Rollup and Parcel recognize as an asset.
const separate = [shaderPlugin, wasmPlugin(`export default new URL("./simd.wasm", import.meta.url);`)];
const library = { ...common, banner, entryPoints: ["src/index.ts"] };
// Webpack 4, which version 1 worked with, cannot read newer syntax.
const target = "es2019";
await Promise.all([
  build({ ...library, target, plugins: embedded, format: "esm", outfile: "dist/index.mjs" }),
  build({ ...library, target, plugins: embedded, format: "cjs", outfile: "dist/index.js" }),
  build({ ...library, plugins: separate, format: "esm", outfile: "dist/slim.mjs" }),
  build({ ...library, plugins: embedded, format: "iife", globalName: "HME", minify: true, outfile: "dist/h264-mp4-encoder.min.js" }),
  build({ ...common, banner, entryPoints: ["src/webgpu/index.ts"], plugins: [shaderPlugin], format: "iife", minify: true, outfile: "dist/h264-mp4-encoder.webgpu.min.js" }),
]);
writeFileSync(join(dist, "worker.js"), `${banner.js}\n${workerScript}`);
copyFileSync(join(root, "build", "simd.wasm"), join(dist, "simd.wasm"));
copyFileSync(join(root, "build", "scalar.wasm"), join(dist, "scalar.wasm"));

// One flat declaration file: the types, then the signatures of the two functions.
execFileSync(process.execPath, [join(root, "node_modules", "typescript", "bin", "tsc"), "--project", "tsconfig.json"], { cwd: root, stdio: "inherit" });
const declaration = name => readText(`build/types/${name}.d.ts`).replace(/^import .*;\r?\n/gm, "").trim();
const functions = "{ createH264MP4Encoder: typeof createH264MP4Encoder; createH264MP4WorkerEncoder: typeof createH264MP4WorkerEncoder }";
const types = [
  '/// <reference lib="dom" />', declaration("types"), declaration("encoder"), declaration("worker-encoder"),
  `declare const HME: ${functions};`, "export default HME;", "",
].join("\n");
for (const file of ["index.d.ts", "index.d.mts"]) writeFileSync(join(dist, file), types);
writeFileSync(join(dist, "webgpu.d.ts"), "// Only has an effect: it adds the backend \"webgpu\".\nexport {};\n");

copyFileSync(join(dist, "h264-mp4-encoder.min.js"), join(legacy, "h264-mp4-encoder.web.js"));
writeFileSync(join(legacy, "h264-mp4-encoder.node.js"), 'module.exports = require("../../dist/index.js");\n');
writeFileSync(join(legacy, "h264-mp4-encoder.d.ts"), 'export * from "../../dist/index.js";\nexport { default } from "../../dist/index.js";\n');

// Everything the demo page needs, ready to be copied to the gh-pages branch.
const demo = join(root, "build", "demo");
mkdirSync(demo, { recursive: true });
copyFileSync(join(root, "demo", "index.html"), join(demo, "index.html"));
copyFileSync(join(dist, "h264-mp4-encoder.min.js"), join(demo, "h264-mp4-encoder.min.js"));

for (const name of readdirSync(dist)) console.log(`dist/${name} ${(statSync(join(dist, name)).size / 1024).toFixed(1)} KB`);
