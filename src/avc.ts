// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Makes the H.264 of a browser's encoder fit our files. Browsers disagree about what they put in
// a stream: some leave the colors unlabeled, and some repeat headers in every frame.
import type { ColorSpace } from "./types.js";

export interface ParameterSets {
  sps: Uint8Array<ArrayBuffer>;
  pps: Uint8Array<ArrayBuffer>;
}

/** Profiles whose SPS has the fields for chroma format, bit depth and scaling matrices. */
const HIGH_PROFILES = [100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135];

/** Bits as text, which is slow but short, and an SPS has only a few dozen bytes. */
const toBits = (bytes: Uint8Array): string => Array.from(bytes, byte => byte.toString(2).padStart(8, "0")).join("");
const fixed = (value: number, size: number): string => value.toString(2).padStart(size, "0");
/** An unsigned Exp-Golomb code. */
const golomb = (value: number): string => "0".repeat(Math.floor(Math.log2(value + 1))) + (value + 1).toString(2);

/**
 * Replaces the optional part of an SPS (the VUI) with one that says how the frames were converted
 * and that they are stored in the order in which they are shown. Throws if the size is not right,
 * or if the encoder says that the order may be another. x264 does that long before it reorders.
 */
export const labelSps = (sps: Uint8Array, width: number, height: number, colorSpace: ColorSpace): Uint8Array<ArrayBuffer> => {
  // Drop the 3 that separates two zeros from a small byte, which is not part of the data.
  const bits = toBits(sps.filter((byte, i) => !(byte === 3 && i > 1 && !sps[i - 1] && !sps[i - 2])));
  let at = 8;
  const read = (size: number): number => {
    if (at + size > bits.length) throw new Error("The browser's encoder returned a damaged SPS");
    return size ? parseInt(bits.slice(at, (at += size)), 2) : 0;
  };
  const readGolomb = (): number => {
    let zeros = 0;
    while (!read(1)) ++zeros;
    return 2 ** zeros - 1 + read(zeros);
  };
  const skipGolombs = (count: number): void => {
    for (; count > 0; --count) readGolomb();
  };
  const readSigned = (): number => {
    const code = readGolomb();
    return code % 2 ? (code + 1) / 2 : -code / 2;
  };

  const profile = read(8);
  read(16); // Constraints and level.
  readGolomb(); // The number of this SPS.
  let chroma = 1;
  if (HIGH_PROFILES.includes(profile)) {
    chroma = readGolomb();
    if (chroma === 3) read(1);
    readGolomb(); // Bit depths.
    readGolomb();
    read(1);
    if (read(1)) {
      for (let list = 0; list < (chroma === 3 ? 12 : 8); ++list) {
        if (!read(1)) continue;
        for (let i = 0, last = 8, next = 8; i < (list < 6 ? 16 : 64); ++i) {
          if (next) next = (last + readSigned() + 256) % 256;
          if (next) last = next;
        }
      }
    }
  }
  readGolomb(); // Size of frame numbers.
  const order = readGolomb();
  if (order === 0) readGolomb();
  if (order === 1) {
    read(1);
    readSigned();
    readSigned();
    for (let count = readGolomb(); count > 0; --count) readSigned();
  }
  const references = readGolomb();
  read(1);
  const columns = readGolomb() + 1;
  const rows = readGolomb() + 1;
  const progressive = read(1);
  if (!progressive) read(1);
  read(1);
  const [left, right, top, bottom] = read(1) ? [readGolomb(), readGolomb(), readGolomb(), readGolomb()] : [0, 0, 0, 0];
  const codedWidth = columns * 16 - (left + right) * 2;
  const codedHeight = (rows * 16 - (top + bottom) * 2) * (2 - progressive);
  if (chroma !== 1) throw new Error("The browser's encoder did not return 4:2:0 video");
  if (codedWidth !== width || codedHeight !== height) {
    throw new Error(`The browser's encoder returned ${codedWidth}x${codedHeight} instead of ${width}x${height}`);
  }
  const end = at;
  if (read(1)) {
    // The VUI. Only its last part matters: how many frames may be reordered.
    if (read(1) && read(8) === 255) read(32); // Aspect ratio.
    if (read(1)) read(1); // Overscan.
    if (read(1) && read(5) & 1) read(24); // Video signal type.
    if (read(1)) skipGolombs(2); // Chroma location.
    if (read(1)) read(65); // Timing.
    let hasBuffers = false;
    for (let model = 0; model < 2; ++model) {
      if (!read(1)) continue;
      hasBuffers = true;
      const count = readGolomb() + 1;
      read(8);
      for (let i = 0; i < count; ++i) {
        skipGolombs(2);
        read(1);
      }
      read(20);
    }
    read(hasBuffers ? 2 : 1); // Low delay, and picture structure.
    if (read(1)) {
      read(1);
      skipGolombs(4); // Limits on sizes and vectors.
      if (readGolomb()) throw new Error("The browser's encoder may reorder frames");
    }
  }

  const labeled = [
    bits.slice(0, end),
    "1", // There is a VUI. It has no aspect ratio (0) and no overscan (0), but
    "001", // a video signal type:
    "101" + "0" + "1", // unspecified format, limited range, and a description of the colors, which are
    fixed(1, 8) + fixed(13, 8) + fixed(colorSpace === "bt601" ? 6 : 1, 8), // the same as in the colr box.
    "00000", // No chroma location, timing, two kinds of buffer models, or picture structure.
    "1" + "1", // Restrictions: motion vectors may point outside of the picture, there are
    golomb(0) + golomb(0) + golomb(15) + golomb(15), // no limits on sizes and vectors,
    golomb(0) + golomb(references), // and no frame is reordered.
    "1", // The end, which is padded with zeros.
  ].join("");
  const result = [sps[0]];
  for (let i = 8; i < labeled.length; i += 8) {
    const byte = parseInt(labeled.slice(i, i + 8).padEnd(8, "0"), 2);
    if (byte < 4 && result.length > 1 && !result.at(-1) && !result.at(-2)) result.push(3);
    result.push(byte);
  }
  return new Uint8Array(result);
};

/** The parameter sets in the `description` (an avcC record) of a WebCodecs decoderConfig. */
export const readDescription = (description: Uint8Array): ParameterSets => {
  const sets: Uint8Array<ArrayBuffer>[] = [];
  // After four bytes of version, profile and level come the size of lengths, and two lists.
  const isValid = description[0] === 1 && (description[4] & 3) === 3;
  for (let at = 5, list = 0; isValid && list < 2; ++list) {
    const count = description[at++] & (list ? 255 : 31);
    if (count !== 1) break;
    const size = (description[at] << 8) | description[at + 1];
    const set = description.slice(at + 2, (at += 2 + size));
    if (size && set.length === size) sets.push(set as Uint8Array<ArrayBuffer>);
  }
  if (sets.length !== 2) throw new Error("The browser's encoder returned an unusable description");
  return { sps: sets[0], pps: sets[1] };
};

/**
 * Keeps only the slices of a length-prefixed access unit. Parameter sets belong into the header
 * of the file; the rest is optional and partly refers to what `labelSps` removes.
 */
export const keepSlices = (unit: Uint8Array<ArrayBuffer>): { data: Uint8Array<ArrayBuffer>; isKey: boolean } => {
  const view = new DataView(unit.buffer, unit.byteOffset, unit.byteLength);
  const slices: Uint8Array[] = [];
  let isKey = false;
  for (let at = 0; at < unit.length; ) {
    const end = at + 4 + (at + 4 < unit.length ? view.getUint32(at) : 0);
    if (end > unit.length || end === at + 4) throw new Error("The browser's encoder returned a damaged frame");
    const type = unit[at + 4] & 31;
    if (type >= 1 && type <= 5) slices.push(unit.subarray(at, end));
    isKey ||= type === 5;
    at = end;
  }
  if (!slices.length) throw new Error("The browser's encoder returned an empty frame");
  return { data: joinBytes(slices), isKey };
};

export const joinBytes = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const joined = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
};
