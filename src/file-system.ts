// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
import { toBytes } from "./native.js";
import type { FileSystem } from "./types.js";

const files = new Map<string, Uint8Array>();
const normalize = (path: string): string => path.replace(/^(\.?\/)+/, "");

const find = (path: string): Uint8Array => {
  const file = files.get(normalize(path));
  if (!file) throw new Error(`No such file: ${path}`);
  return file;
};

function readFile(path: string, options: { encoding: "utf8"; flags?: string }): string;
function readFile(path: string, options?: { encoding?: "binary"; flags?: string }): Uint8Array;
function readFile(path: string, options?: { encoding?: string }): string | Uint8Array {
  const file = find(path);
  return options?.encoding === "utf8" ? new TextDecoder().decode(file) : file.slice();
}

/** Shared by all encoders, and copies what goes in and out, as in version 1. */
export const fileSystem: FileSystem = {
  readFile,
  writeFile(path, data) {
    files.set(normalize(path), typeof data === "string" ? new TextEncoder().encode(data) : toBytes(data).slice());
  },
  unlink(path) {
    find(path);
    files.delete(normalize(path));
  },
  rename(from, to) {
    const file = find(from);
    files.delete(normalize(from));
    files.set(normalize(to), file);
  },
  // Files may have any path, so there is nothing to create.
  mkdir() {},
  readdir(path) {
    const folder = normalize(`${path}/`).replace(/\/+$/, "/");
    const inside = [...files.keys()].filter(name => name.startsWith(folder));
    return [".", "..", ...new Set(inside.map(name => name.slice(folder.length).split("/")[0]))];
  },
  stat: path => ({ size: find(path).length }),
};
