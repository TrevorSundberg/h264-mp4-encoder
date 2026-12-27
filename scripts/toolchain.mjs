// Finds wasi-sdk, or downloads the pinned release into .toolchain after checking its hash.
// Set WASI_SDK_PATH to use your own copy.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const VERSION = "35.0";
const SHA256 = {
  "arm64-linux": "9f80f1cf1a9fcbcd205a9ac1f0a73b3e979b1f21a91838969429a4fd6401c76d",
  "arm64-macos": "257b6c4cf1fa06006418c59e7c53a5ccf7d7020a8f18698ddef5550c17db3109",
  "arm64-windows": "954213d3a1dd008ae82d0b028a1721f51dc1dd4c41b1ec12595b8c7ebff4e7c5",
  "x86_64-linux": "92848e3c1e3ba924d88489232ab916af7e7ff143ae9dd5f0e437ee0ba4e88d72",
  "x86_64-macos": "6499bc021cfe4d9130505ea54e3fa2334c994db8839051fb400eefbbe55f3b52",
  "x86_64-windows": "1b7b1a913800d15a033e70ec0d2ea5809023e683e08d0d57fd88c752545935ab",
};
const root = resolve(import.meta.dirname, "..");
const exe = process.platform === "win32" ? ".exe" : "";

/** Downloads a large file, continuing where it stopped if the connection drops. */
async function download(url) {
  let chunks = [];
  let size = 0;
  for (let failures = 0; ; ) {
    const before = size;
    try {
      const response = await fetch(url, { headers: size ? { range: `bytes=${size}-` } : {} });
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
      if (response.status !== 206) {
        chunks = [];
        size = 0;
      }
      for await (const chunk of response.body) {
        chunks.push(chunk);
        size += chunk.length;
      }
      return Buffer.concat(chunks);
    } catch (error) {
      // Only attempts that got nothing new count towards giving up.
      failures = size > before ? 0 : failures + 1;
      if (failures === 5) throw new Error(`Cannot download ${url}: ${error.cause?.message ?? error.message}`, { cause: error });
      console.log(`Connection lost after ${(size / 1e6).toFixed(1)} MB, retrying`);
      await new Promise(resolve => setTimeout(resolve, 1000 * (failures + 1)));
    }
  }
}

/** Path of the clang that targets WebAssembly. */
export async function findClang() {
  const own = process.env.WASI_SDK_PATH;
  if (own) {
    const clang = join(own, "bin", `clang${exe}`);
    if (!existsSync(clang)) throw new Error(`WASI_SDK_PATH is set, but ${clang} does not exist`);
    return clang;
  }

  const cpu = { arm64: "arm64", x64: "x86_64" }[process.arch];
  const os = { win32: "windows", darwin: "macos", linux: "linux" }[process.platform];
  const target = `${cpu}-${os}`;
  if (!SHA256[target]) throw new Error(`No wasi-sdk release for ${process.platform}/${process.arch}; set WASI_SDK_PATH`);

  const cache = join(root, ".toolchain");
  const home = join(cache, `wasi-sdk-${VERSION}-${target}`);
  const clang = join(home, "bin", `clang${exe}`);
  if (existsSync(clang)) return clang;

  const url = `https://github.com/WebAssembly/wasi-sdk/releases/download/wasi-sdk-${VERSION.split(".")[0]}/wasi-sdk-${VERSION}-${target}.tar.gz`;
  console.log(`Downloading ${url}`);
  const archive = await download(url);
  const hash = createHash("sha256").update(archive).digest("hex");
  if (hash !== SHA256[target]) throw new Error(`Checksum mismatch: expected ${SHA256[target]}, got ${hash}`);

  // Unpack beside the final name, so an interrupted run is never mistaken for a finished one.
  const partial = `${home}.partial`;
  rmSync(partial, { recursive: true, force: true });
  mkdirSync(partial, { recursive: true });
  const file = join(partial, "sdk.tar.gz");
  writeFileSync(file, archive);
  execFileSync("tar", ["-xzf", "sdk.tar.gz", "--strip-components=1"], { cwd: partial, stdio: "inherit" });
  rmSync(file);
  renameSync(partial, home);
  return clang;
}

export const readText = path => readFileSync(join(root, path), "utf8");
export { root };
