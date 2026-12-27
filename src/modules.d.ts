/** Supplied by scripts/build.mjs: gzip in base64 where it is embedded, or a URL in the slim build. */
declare module "*.wasm" {
  const source: string | URL;
  export default source;
}

/** The version of the package, from scripts/build.mjs. */
declare const VERSION: string;

/** src/worker.ts, bundled into one string by scripts/build.mjs. */
declare module "virtual:worker" {
  const script: string;
  export default script;
}
