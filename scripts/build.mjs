// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// npm starts the native Tower builder with the pinned release of the Tower CLI.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const windows = process.platform === "win32";
const mac = process.platform === "darwin";
const env = { ...process.env };
const args = process.argv.slice(2);
const portable = path => path.split(sep).join("/");
const read = file => readFileSync(resolve(root, file));
const launch = (name, argv, stdio = "inherit") => spawnSync(name, argv, { cwd: root, env, stdio, windowsHide: true });
const available = name => launch(name, ["--version"], "ignore").status === 0;
function run(name, argv) {
  const result = launch(name, argv);
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(name + " failed");
}

const manifest = read("scripts/build/tower/MANIFEST");
function install(destination) {
  const platform = (windows ? "windows" : mac ? "macos" : "linux") + "-" + process.arch;
  const { version, [platform]: digest } = JSON.parse(manifest);
  if (!/^v\d+\.\d+\.\d+$/.test(version) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid Tower pin for " + platform);
  const name = "tower-" + platform;
  const home = destination ?? join(root, ".toolchain", name + "-" + version + "-" + digest.slice(0, 12));
  if (!existsSync(home)) {
    mkdirSync(dirname(home), { recursive: true });
    const temp = mkdtempSync(join(dirname(home), ".tower-"));
    try {
      const file = name + (windows ? ".zip" : ".tar.gz");
      const archive = join(temp, file);
      const url = "https://github.com/TrevorSundberg/tower/releases/download/" + version + "/" + file;
      console.log("Downloading", url);
      run(windows ? "curl.exe" : "curl", ["-qfsSL", "--retry", "5", "--retry-all-errors", "-o", archive, url]);
      if (createHash("sha256").update(read(archive)).digest("hex") !== digest) throw new Error("SHA-256 mismatch for " + file);
      // Git for Windows can put GNU tar first on PATH. Use Windows' ZIP reader.
      run(windows ? join(process.env.SystemRoot, "System32", "tar.exe") : "tar", ["-xf", archive, "-C", temp]);
      // Releases from the previous Tower publisher have the same files but no
      // toolchain.json. Describe only the pinned, digest-verified archive.
      const tools = join(temp, "tower"), metadata = join(tools, "toolchain.json");
      if (!existsSync(metadata)) {
        const executable = windows ? "lib/node.exe" : "lib/node", driver = "lib/host.mjs", sdk = "lib/targets/sdk";
        for (const entry of [executable, driver, sdk]) if (!existsSync(join(tools, entry))) throw new Error("Missing Tower file " + entry);
        const runtime = platform.replace("windows-", "win-").replace("macos-", "darwin-");
        writeFileSync(metadata, JSON.stringify({ schema: 1, platform: runtime, executable, driver, sdk }) + "\n", { flag: "wx" });
      }
      renameSync(tools, home);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  return home;
}

function container() {
  const engine = ["docker", "podman"].find(name => launch(name, ["info"], "ignore").status === 0);
  if (!engine) throw new Error("This build needs Docker or Podman");
  const recipe = "scripts/build/Dockerfile";
  if (env.H264_TOWER_HOME && JSON.parse(read(join(env.H264_TOWER_HOME, "toolchain.json"))).platform !== "linux-x64") {
    throw new Error("For container builds use the Linux x64 Tower release or unset H264_TOWER_HOME.");
  }
  const stage = env.H264_TOWER_HOME ? "tools" : "release";
  const hash = createHash("sha256").update(read(recipe)).update(manifest).update(read("scripts/build.mjs")).update(stage);
  const image = "h264-mp4-encoder-build:" + hash.digest("hex").slice(0, 16);
  if (launch(engine, ["image", "inspect", image], "ignore").status !== 0) {
    run(engine, ["build", "--platform", "linux/amd64", "--target", stage, "-t", image, "-f", recipe, "scripts"]);
  }
  const options = ["run", "--rm", "--platform", "linux/amd64", "-v", root + ":/src", "-w", "/src"];
  if (engine === "podman" && process.platform === "linux" && process.getuid() !== 0) options.push("--userns=keep-id");
  else if (process.getuid) options.push("--user", process.getuid() + ":" + process.getgid());
  if (args[0] === "--tool") options.push("--security-opt", "seccomp=unconfined");
  for (const name of ["H264_WASM_PIPELINE", "H264_SLP", "CLANG", "WASM_LD"]) if (env[name] !== undefined) options.push("-e", name);
  if (env.H264_TOWER_HOME) options.push("-v", resolve(env.H264_TOWER_HOME) + ":/opt/tower:ro");
  return launch(engine, [...options, image, "node", "scripts/build.mjs", ...args]);
}

function native() {
  const tool = args[0] === "--tool";
  if (tool && (!args[1]?.endsWith(".tower") || process.platform !== "linux")) throw new Error("--tool needs a .tower file and a Linux host or container");
  const entry = windows ? "windows" : mac ? "macos_" + process.arch : "linux";
  const source = tool ? args.splice(0, 2)[1] : "scripts/build/" + entry + ".tower";
  const program = "build/tools/" + (tool ? basename(source, ".tower") : windows ? "build.exe" : "build");
  const home = env.H264_TOWER_HOME ? resolve(env.H264_TOWER_HOME) : install();
  const { schema, executable, driver, sdk } = JSON.parse(read(join(home, "toolchain.json")));
  if (schema !== 1) throw new Error("Unsupported Tower toolchain schema " + schema);
  env.H264_TOWER_COMMAND = portable(join(home, executable));
  env.H264_TOWER_DRIVER = driver ? portable(join(home, driver)) : "";
  env.H264_TOWER_SDK = portable(join(home, sdk));
  env.H264_BUILD_NODE = portable(process.execPath);
  env.H264_TOOL_ARCH = process.arch;
  mkdirSync(join(root, "build/tools"), { recursive: true });
  run(env.H264_TOWER_COMMAND, [...(driver ? [env.H264_TOWER_DRIVER] : []), source, "--project-root", ".", "--process", "-o", program]);
  return launch(resolve(root, program), args);
}

if (args[0] === "--check") {
  await import("../build/test/run.mjs");
} else if (args[0] === "--bootstrap") {
  install("/opt/tower");
} else {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  const dirs = [`/usr/lib/${arch}-linux-gnu`, `/lib/${arch}-linux-gnu`, `/usr/${arch}-linux-gnu/lib`, "/usr/lib64", "/lib64", "/usr/lib", "/lib"];
  const linux = process.platform === "linux" && ["Scrt1.o", "libc.so.6"].every(file => dirs.some(dir => existsSync(join(dir, file))));
  const local = args[0] === "--tool" ? linux && process.arch === "x64" && available("clang-19")
    : (windows && process.arch === "x64") || ((mac || linux) && ["arm64", "x64"].includes(process.arch));
  const mode = env.H264_BUILD_ENVIRONMENT ?? (local ? "native" : "container");
  if (mode !== "native" && mode !== "container") throw new Error("unknown H264_BUILD_ENVIRONMENT " + mode);
  const result = mode === "native" ? native() : container();
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
