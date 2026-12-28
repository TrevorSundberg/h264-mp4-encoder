// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// An H.264 encoder (constrained baseline profile) in compute shaders, written from the standard,
// ITU-T H.264. Numbers of clauses in the comments refer to it. Planes hold four pixels per u32.
import { MATRICES } from "../color.js";
import { evenSize } from "../settings.js";
import { ROUNDS } from "./deblocking.js";
import { TABLES } from "./tables.js";
import type { ColorSpace } from "../types.js";

/** Pixels around the reference picture that motion vectors may use. Chroma has half as many. */
const PAD = 32;
/** The same around the pictures that are a quarter as wide and high. */
const LOW_PAD = 20;
/** Words per macroblock in `levels` and `blocks`. See `common` for what they hold. */
const LEVEL_WORDS = 232;
const BLOCK_WORDS = 16;
/** Bytes of a macroblock that can never be exceeded, as the quantizer is 10 or more. */
const MAX_BYTES = 640;

export interface Pass {
  /** Buffers by binding number. `texture` is the picture, `frame` and `wave` are uniform. */
  bindings: string[];
  code: string;
  /** Workgroups to dispatch. For key frames, `intra` needs other numbers. */
  groups: number[];
}

export interface Sizes {
  columns: number;
  rows: number;
  /** Bytes of every buffer. */
  buffers: Record<string, number>;
  /** Where the bits of the slice start in `bits`; the words before hold the size and the last skip run. */
  headerBits: number;
}

export const sizesOf = (width: number, height: number): Sizes => {
  const columns = Math.ceil(width / 16);
  const rows = Math.ceil(height / 16);
  const count = columns * rows;
  return {
    columns,
    rows,
    headerBits: 256,
    buffers: {
      picture: count * 384,
      recon: count * 384,
      reference: ((columns * 16 + PAD * 2) * (rows * 16 + PAD * 2) * 3) / 2,
      low: (columns * 4 + LOW_PAD * 2) * (rows * 4 + LOW_PAD * 2) * 2,
      levels: count * LEVEL_WORDS * 4,
      blocks: count * BLOCK_WORDS * 4,
      motion: count * 16,
      search: count * 16,
      costs: count * 128,
      todo: 80 + Math.ceil(columns / 6) * rows * 20,
      moving: 32 + count * 4 + Math.ceil(columns / 2) * Math.ceil(rows / 2) * 4,
      prints: (columns + LOW_PAD / 2) * (rows * 4 + LOW_PAD * 2) * 8,
      bits: count * MAX_BYTES + 64,
    },
  };
};

/** Places of the coefficients in zigzag order, in blocks that are stored column by column. */
const ZIGZAG = [0, 4, 1, 2, 5, 8, 12, 9, 6, 3, 7, 10, 13, 14, 11, 15];

const each = (count: number, code: (i: number) => string): string => Array.from({ length: count }, (_, i) => code(i)).join("\n  ");

export const createPasses = (width: number, height: number, colorSpace: ColorSpace): Record<string, Pass> => {
  const { columns, rows, buffers } = sizesOf(width, height);
  const count = columns * rows;
  const video = evenSize({ width, height });
  const [y, u, v] = MATRICES[colorSpace];

  const common = `
const COLUMNS = ${columns}u;
const ROWS = ${rows}u;
const COUNT = ${count}u;
const PAD = ${PAD};
// Rows of words, and where the planes of chroma start.
const LUMA = ${columns * 4}u;
const CHROMA = ${columns * 2}u;
const U_AT = ${count * 64}u;
const V_AT = ${count * 80}u;
const REF_LUMA = ${columns * 4 + PAD / 2}u;
const REF_CHROMA = ${columns * 2 + PAD / 4}u;
const REF_ROWS = ${rows * 16 + PAD * 2}u;
const REF_U = REF_LUMA * REF_ROWS;
const REF_V = REF_U + REF_CHROMA * REF_ROWS / 2u;

// levels: 8 words for each of 16 luma and 8 chroma blocks (two coefficients per word, column by
// column), the DC of luma and chroma, and 28 words about the blocks: what the quantizer found, and
// later where their bits start.
const LEVELS = ${LEVEL_WORDS}u;
const LUMA_DC = 192u;
const CHROMA_DC = 200u;
const NOTES = 204u;

// blocks: flags, prediction modes of 4x4 blocks (2), number of coefficients (6), coded modes (2)
// or motion vector differences (4), skipped macroblocks before this one, and the first bit.
const BLOCK = ${BLOCK_WORDS}u;
const MODES = 1u;
const COUNTS = 4u;
const CODES = 10u;
const RUN = 14u;
const START = 15u;

const LOW_PAD = ${LOW_PAD};
const LOW_WORDS = ${columns + LOW_PAD / 2}u;
const LOW_ROWS = ${rows * 4 + LOW_PAD * 2}u;

// \`moving\` has the arguments of indirect dispatches for the macroblocks that need a search, and for
// squares of four, and then both lists.
const MOVING = 8u;
const MOVING_SQUARES = MOVING + COUNT;

/// Instead of a motion vector, in intra macroblocks.
const NO_VECTOR = 0x80008000u;
const size = vec2u(COLUMNS, ROWS);

/// In P frames, of every CHAIN diagonals one has no intra macroblocks. This limits how many depend
/// on each other, and so the number of steps to encode them. \`todo\` has the arguments of an indirect
/// dispatch for each step, and from TODO on the macroblocks of each, PER_CHAIN at most.
const CHAIN = 6u;
const TODO = 20u;
const PER_CHAIN = ${Math.ceil(columns / 6) * rows}u;

const INTRA = 64u;
const INTRA_16 = 128u;
const SKIP = 4096u;

struct Frame {
  qp: u32, chroma_qp: u32, is_key: u32, start: u32,
  low: u32, lambda: f32, chroma_weight: f32, dc_unscale: i32,
  scale: vec4i, chroma_scale: vec4i,     // forward quantizer by position class
  unscale: vec4i, chroma_unscale: vec4i, // and back
  luma_edge: vec4i, chroma_edge: vec4i,  // alpha, beta
  luma_clip: vec4i, chroma_clip: vec4i,  // tC0 by strength
}

fn unpack(word: u32) -> vec4i { return vec4i((vec4u(word) >> vec4u(0, 8, 16, 24)) & vec4u(255)); }
fn pack(color: vec4i) -> u32 {
  let c = vec4u(clamp(color, vec4i(0), vec4i(255)));
  return c.x | (c.y << 8) | (c.z << 16) | (c.w << 24);
}
fn pack_vector(v: vec2i) -> u32 { return (u32(v.x) & 0xffffu) | (u32(v.y) << 16); }
fn unpack_vector(word: u32) -> vec2i { return vec2i(i32(word << 16) >> 16, i32(word) >> 16); }
// Column and row of a 4x4 block in a macroblock, by its number in coding order.
fn block_at(i: u32) -> vec2u { return vec2u((i & 1) | ((i >> 1) & 2), ((i >> 1) & 1) | ((i >> 2) & 2)); }
fn median(a: vec2i, b: vec2i, c: vec2i) -> vec2i { return max(min(a, b), min(max(a, b), c)); }
/// Bits of the difference of a vector, in quarter pixels.
fn vector_bits(v: vec2i) -> f32 {
  let bits = 3 + 2 * firstLeadingBit(abs(v));
  return f32(bits.x + bits.y);
}
/// Keeps a vector in full pixels, and the pixels around it, inside of the padded reference.
fn limit(v: vec2i, mb: vec2i) -> vec2i { return clamp(v, -24 - mb * 16, (vec2i(size) - mb) * 16 + 8); }
fn block_number(p: vec2u) -> u32 { return (p.x & 1) | ((p.y & 1) << 1) | ((p.x & 2) << 1) | ((p.y & 2) << 2); }
`;

  const transform = `
alias Block = array<vec4i, 4>;

fn transpose4(m: Block) -> Block {
  return Block(vec4i(m[0].x, m[1].x, m[2].x, m[3].x), vec4i(m[0].y, m[1].y, m[2].y, m[3].y),
               vec4i(m[0].z, m[1].z, m[2].z, m[3].z), vec4i(m[0].w, m[1].w, m[2].w, m[3].w));
}
fn butterfly(m: Block) -> Block {
  let a = m[0] + m[3]; let b = m[1] + m[2]; let c = m[1] - m[2]; let d = m[0] - m[3];
  return Block(a + b, d + c, a - b, d - c);
}
fn hadamard(m: Block) -> Block { return butterfly(transpose4(butterfly(m))); }
fn satd(m: Block) -> i32 {
  let t = hadamard(m);
  let s = abs(t[0]) + abs(t[1]) + abs(t[2]) + abs(t[3]);
  return (s.x + s.y + s.z + s.w) >> 1;
}
/// The same for one line
fn forward_line(v: vec4i) -> vec4i {
  let a = v.x + v.w; let b = v.y + v.z; let c = v.y - v.z; let d = v.x - v.w;
  return vec4i(a + b, 2 * d + c, a - b, d - 2 * c);
}
fn inverse_line(v: vec4i) -> vec4i {
  let a = v.x + v.z; let b = v.x - v.z; let c = (v.y >> 1) - v.w; let d = v.y + (v.w >> 1);
  return vec4i(a + d, b + c, b - c, a - d);
}
fn forward_half(m: Block) -> Block {
  let a = m[0] + m[3]; let b = m[1] + m[2]; let c = m[1] - m[2]; let d = m[0] - m[3];
  return Block(a + b, 2 * d + c, a - b, d - 2 * c);
}
// Rows of pixels in, columns of coefficients out. Clause 8.5.12.2 is the way back, rows first.
fn forward(m: Block) -> Block { return forward_half(transpose4(forward_half(m))); }
fn inverse_half(m: Block) -> Block {
  let a = m[0] + m[2]; let b = m[0] - m[2]; let c = (m[1] >> vec4u(1)) - m[3]; let d = m[1] + (m[3] >> vec4u(1));
  return Block(a + d, b + c, b - c, a - d);
}
fn inverse(m: Block) -> Block {
  let t = inverse_half(transpose4(inverse_half(m)));
  return Block((t[0] + 32) >> vec4u(6), (t[1] + 32) >> vec4u(6), (t[2] + 32) >> vec4u(6), (t[3] + 32) >> vec4u(6));
}
// Coefficients come in columns, so factors for even and odd columns differ. x is for even rows
// and columns, y for odd ones, and z for the others.
fn quantize_column(c: vec4i, f: vec4i, round: i32, bits: u32) -> vec4i {
  let level = (abs(c) * f + round) >> vec4u(bits);
  return select(level, -level, c < vec4i(0));
}
fn quantize_block(m: Block, f: vec4i, round: i32, bits: u32) -> Block {
  return Block(quantize_column(m[0], f.xzxz, round, bits), quantize_column(m[1], f.zyzy, round, bits),
               quantize_column(m[2], f.xzxz, round, bits), quantize_column(m[3], f.zyzy, round, bits));
}
fn unquantize(m: Block, f: vec4i) -> Block { return Block(m[0] * f.xzxz, m[1] * f.zyzy, m[2] * f.xzxz, m[3] * f.zyzy); }
fn count_block(m: Block) -> u32 {
  let one = vec4i(1);
  let n = min(abs(m[0]), one) + min(abs(m[1]), one) + min(abs(m[2]), one) + min(abs(m[3]), one);
  return u32(n.x + n.y + n.z + n.w);
}
`;

  const passes: Record<string, Pass> = {};

  // The last column or row of an odd size counts twice. Even sizes do not need this check.
  const pixel = width % 2 || height % 2 ? `min(vec2u(x, y), vec2u(${width - 1}, ${height - 1}))` : "vec2u(x, y)";
  passes.convert = {
    bindings: ["texture", "picture="],
    groups: [Math.ceil(columns / 4), rows],
    code: `${common}
fn rgb(x: u32, y: u32) -> vec3i {
  return vec3i(textureLoad(image, ${pixel}, 0).rgb * 255 + 0.5);
}
fn luma(color: vec3i) -> u32 { return u32((dot(color, vec3i(${y})) + ${(16 << 15) + (1 << 14)}) >> 15); }
fn chroma(sum: vec3i, row: vec3i) -> u32 { return u32((dot(sum, row) + ${(128 << 17) + (1 << 16)}) >> 17); }

@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  let x = id.x * 8;
  let y = id.y * 2;
  if (x >= COLUMNS * 16 || y >= ROWS * 16) { return; }
  var top: vec2u;
  var bottom: vec2u;
  var u: u32;
  var v: u32;
  for (var i = 0u; i < 4; i++) {
    let left = min(x + i * 2, ${video.width - 2}u);
    let above = min(y, ${video.height - 2}u);
    var a = rgb(left, above);
    var b = rgb(left + 1, above);
    var c = rgb(left, above + 1);
    let d = rgb(left + 1, above + 1);
    let sum = a + b + c + d;
    // Beyond the picture, its last pixels and its last colors are repeated, as for I420.
    if (x + i * 2 >= ${video.width}) { a = b; c = d; }
    if (y >= ${video.height}) { a = c; b = d; }
    let shift = i % 2 * 16;
    top[i / 2] |= (luma(a) | (luma(b) << 8)) << shift;
    bottom[i / 2] |= (luma(c) | (luma(d) << 8)) << shift;
    u |= chroma(sum, vec3i(${u})) << (i * 8);
    v |= chroma(sum, vec3i(${v})) << (i * 8);
  }
  let at = y * LUMA + x / 4;
  picture[at] = top.x;
  picture[at + 1] = top.y;
  picture[at + LUMA] = bottom.x;
  picture[at + LUMA + 1] = bottom.y;
  picture[U_AT + id.y * CHROMA + id.x] = u;
  picture[V_AT + id.y * CHROMA + id.x] = v;
}`,
  };

  /** The same for BGRA. */
  passes.swapped = { ...passes.convert, code: passes.convert.code.replace(".rgb", ".bgr") };

  // ---------------------------------------------------------------------------------------------
  // Key frames. A macroblock needs the finished ones to its left, above, and above to the right,
  // so those with the same x + 2y are encoded together.
  // Every pixel of the 9 modes of 4x4 blocks (clause 8.3.1.2) is one of 40 values: the 13 pixels
  // around the block, from the left column upwards to the end of the row above; the means of each
  // and the next one; the means of each, twice, with both neighbors; and the mean of the block.
  const pixelOf = (mode: number, x: number, y: number): number => {
    const mean2 = (i: number) => 13 + i;
    const mean3 = (i: number) => 26 + i;
    const half = (value: number) => value >> 1;
    switch (mode) {
      case 0: return 5 + x;
      case 1: return 3 - y;
      case 2: return 39;
      case 3: return mean3(6 + x + y);
      case 4: return mean3(4 + x - y);
      case 5:
        if (2 * x - y < -1) return mean3(5 - y);
        return (y & 1 ? mean3 : mean2)(4 + x - half(y));
      case 6:
        if (2 * y - x < -1) return mean3(3 + x);
        return x & 1 ? mean3(4 - y + half(x)) : mean2(3 - y + half(x));
      case 7: return y & 1 ? mean3(6 + x + half(y)) : mean2(5 + x + half(y));
      default:
        if (x + 2 * y > 5) return 0;
        if (x + 2 * y === 5) return mean3(0);
        return (x & 1 ? mean3 : mean2)(2 - y - half(x));
    }
  };
  const pixelTable = Array.from({ length: 36 }, (_, i) => [3, 2, 1, 0].reduce((word, x) => word * 256 + pixelOf(i >> 2, x, i & 3), 0));

  /** Prediction of the luma of a whole macroblock from the pixels around it, which `at` gives. */
  const whole = `
var<workgroup> source: array<u32, 64>;
var<workgroup> flat_luma: i32;
var<workgroup> plane_luma: vec3i; // Its middle and slopes

fn source_block(p: vec2u) -> Block {
  let i = p.y * 16 + p.x;
  return Block(unpack(source[i]), unpack(source[i + 4]), unpack(source[i + 8]), unpack(source[i + 12]));
}
fn subtract(a: Block, b: Block) -> Block { return Block(a[0] - b[0], a[1] - b[1], a[2] - b[2], a[3] - b[3]); }
fn sloped(plane: vec3i, x: i32, y: i32, middle: i32) -> vec4i {
  return clamp((plane.x + plane.y * (vec4i(0, 1, 2, 3) + x - middle) + plane.z * (y - middle) + 16) >> vec4u(5), vec4i(0), vec4i(255));
}
fn row_16(mode: u32, x: i32, y: i32) -> vec4i {
  if (mode == 0) { return vec4i(at(x, -1), at(x + 1, -1), at(x + 2, -1), at(x + 3, -1)); }
  if (mode == 1) { return vec4i(at(-1, y)); }
  if (mode == 2) { return vec4i(flat_luma); }
  return sloped(plane_luma, x, y, 7);
}
fn predict_16(mode: u32, p: vec2u) -> Block {
  let x = i32(p.x) * 4;
  let y = i32(p.y) * 4;
  return Block(row_16(mode, x, y), row_16(mode, x, y + 1), row_16(mode, x, y + 2), row_16(mode, x, y + 3));
}
fn sum_edges(part: u32, has_left: bool, has_top: bool) {
  if (part == 0) {
    var row = 0;
    var column = 0;
    for (var i = 0; i < 16; i++) { row += at(i, -1); column += at(-1, i); }
    flat_luma = select(select(128, (column + 8) >> 4, has_left), select((row + 8) >> 4, (row + column + 16) >> 5, has_left), has_top);
  } else {
    var slope = vec2i(0);
    for (var i = 0; i < 8; i++) { slope += (i + 1) * vec2i(at(8 + i, -1) - at(6 - i, -1), at(-1, 8 + i) - at(-1, 6 - i)); }
    plane_luma = vec3i(16 * (at(-1, 15) + at(15, -1)), (5 * slope + 32) >> vec2u(6));
  }
}
`;

  passes.intra = {
    bindings: ["frame", "wave", "picture", "recon=", "blocks=", "levels=", "motion=", "todo"],
    groups: [Math.ceil(columns / 6) * rows], // At most: P frames only do those that `pick` has listed.
    code: `${common}${transform}${whole}
// The macroblock with the row above it (and 4 pixels more) and the column to its left, in rows of 32.
var<workgroup> luma: array<i32, 544>;
fn at(x: i32, y: i32) -> i32 { return luma[(y + 1) * 32 + x + 1]; }
var<workgroup> source_chroma: array<u32, 32>;
var<workgroup> chroma: array<i32, 162>;
var<workgroup> flat_chroma: array<i32, 8>;
var<workgroup> plane_chroma: array<vec3i, 2>;
// The 40 values of two blocks
var<workgroup> values: array<i32, 80>;
var<workgroup> best: array<atomic<u32>, 2>;
var<workgroup> sums: array<atomic<i32>, 8>;
var<workgroup> total_4: atomic<i32>;
var<workgroup> predicted: array<i32, 256>;
var<workgroup> work: array<i32, 512>;
var<workgroup> found: array<i32, 384>;
var<workgroup> counted: array<u32, 96>; // In each column of a block
var<workgroup> counts: array<u32, 24>;
var<workgroup> modes: array<u32, 16>;
var<workgroup> codes: array<u32, 16>;
var<workgroup> dc: array<i32, 16>;
var<workgroup> dc_levels: array<i32, 24>;
var<workgroup> choice: vec4u; // Whether the macroblock is predicted as a whole, how, and the mode of chroma

const PIXELS = array<u32, 36>(${pixelTable.map(word => `${word}u`)});

fn chroma_at(c: i32, x: i32, y: i32) -> i32 { return chroma[c * 81 + (y + 1) * 9 + x + 1]; }

fn source_chroma_block(c: u32, p: vec2u) -> Block {
  let i = c * 16 + p.y * 8 + p.x;
  return Block(unpack(source_chroma[i]), unpack(source_chroma[i + 2]), unpack(source_chroma[i + 4]), unpack(source_chroma[i + 6]));
}

fn edge(p: vec2i, i: i32, has_right: bool) -> i32 {
  if (i < 4) { return at(p.x - 1, p.y + 3 - max(i, 0)); }
  return at(p.x + min(i, select(8, 12, has_right)) - 5, p.y - 1);
}
fn row_4(base: u32, pixels: u32) -> vec4i {
  let places = i32(base) + unpack(pixels);
  return vec4i(values[places.x], values[places.y], values[places.z], values[places.w]);
}
fn row_chroma(mode: u32, c: i32, x: i32, y: i32) -> vec4i {
  if (mode == 0) { return vec4i(flat_chroma[c * 4 + y / 4 * 2 + x / 4]); }
  if (mode == 1) { return vec4i(chroma_at(c, -1, y)); }
  if (mode == 2) { return vec4i(chroma_at(c, x, -1), chroma_at(c, x + 1, -1), chroma_at(c, x + 2, -1), chroma_at(c, x + 3, -1)); }
  return sloped(plane_chroma[c], x, y, 3);
}
fn predict_chroma(mode: u32, plane: u32, p: vec2u) -> Block {
  let x = i32(p.x) * 4;
  let y = i32(p.y) * 4;
  let c = i32(plane);
  return Block(row_chroma(mode, c, x, y), row_chroma(mode, c, x, y + 1), row_chroma(mode, c, x, y + 2), row_chroma(mode, c, x, y + 3));
}

// Four invocations share a block, and take a row or a column each: id % 4 of block id / 4. After
// every step they swap, through one half of \`work\` and then the other.
fn put_line(id: u32, half: u32, v: vec4i) {
  let at = half * 256 + id / 4 * 16 + id % 4;
  work[at] = v.x; work[at + 4] = v.y; work[at + 8] = v.z; work[at + 12] = v.w;
}
fn get_line(id: u32, half: u32) -> vec4i {
  let at = half * 256 + id * 4;
  return vec4i(work[at], work[at + 1], work[at + 2], work[at + 3]);
}
fn start_row(id: u32, pixels: u32, prediction: vec4i) {
  let at = id * 4;
  predicted[at] = prediction.x; predicted[at + 1] = prediction.y; predicted[at + 2] = prediction.z; predicted[at + 3] = prediction.w;
  put_line(id, 0, forward_line(unpack(pixels) - prediction));
}
/// Returns the first coefficient, which is not quantized if there is a transform of its own for it.
fn code_column(id: u32, block: u32, scale: vec4i, unscale: vec4i, bits: u32, has_dc: bool) -> i32 {
  var c = forward_line(get_line(id, 0));
  let dc = c.x;
  if (has_dc && id % 4 == 0) { c.x = 0; }
  let is_odd = id % 2 == 1;
  let level = quantize_column(c, select(scale.xzxz, scale.zyzy, is_odd), (1 << bits) / 3, bits);
  let at = block * 16 + id % 4 * 4;
  found[at] = level.x; found[at + 1] = level.y; found[at + 2] = level.z; found[at + 3] = level.w;
  let some = min(abs(level), vec4i(1));
  counted[block * 4 + id % 4] = u32(some.x + some.y + some.z + some.w);
  put_line(id, 1, level * select(unscale.xzxz, unscale.zyzy, is_odd));
  return dc;
}
fn back_to_columns(id: u32, coefficients: vec4i) { put_line(id, 0, inverse_line(coefficients)); }
/// The finished pixels of a column
fn finish_column(id: u32) -> vec4i {
  let at = id / 4 * 16 + id % 4;
  return clamp(vec4i(predicted[at], predicted[at + 4], predicted[at + 8], predicted[at + 12]) + ((inverse_line(get_line(id, 0)) + 32) >> vec4u(6)), vec4i(0), vec4i(255));
}
/// In the block p of luma
fn store_column(p: vec2u, column: u32, v: vec4i) {
  let at = p.y * 128 + p.x * 4 + column + 33;
  luma[at] = v.x; luma[at + 32] = v.y; luma[at + 64] = v.z; luma[at + 96] = v.w;
}
fn quantize_dc(value: vec4i, scale: i32, bits: u32) -> vec4i {
  let level = (abs(value) * scale + (1 << bits) / 3) >> vec4u(bits);
  return select(level, -level, value < vec4i(0));
}

@compute @workgroup_size(64) fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) id: u32) {
  // In a P frame, those that \`pick\` has marked are predicted as a whole.
  let is_key = frame.is_key == 1;
  var my = wave.y + group.x;
  var mx = wave.x - 2 * my;
  if (!is_key) {
    let marked = todo[TODO + wave.x * PER_CHAIN + group.x];
    my = marked / COLUMNS;
    mx = marked % COLUMNS;
  }
  let mb = my * COLUMNS + mx;
  let luma_at = my * 16 * LUMA + mx * 4;
  let chroma_base = my * 8 * CHROMA + mx * 2;
  let has_left = mx > 0;
  let has_top = my > 0;
  let has_corner = has_top && mx + 1 < COLUMNS;

  source[id] = picture[luma_at + id / 4 * LUMA + id % 4];
  if (id < 32) { source_chroma[id] = picture[select(U_AT, V_AT, id >= 16) + chroma_base + id % 16 / 2 * CHROMA + id % 2]; }
  if (id < 21) {
    var value = 128;
    if (has_top && (id > 0 || has_left) && (id < 17 || has_corner)) {
      let x = mx * 16 + id - 1;
      value = i32((recon[(my * 16 - 1) * LUMA + x / 4] >> (x % 4 * 8)) & 255);
    }
    luma[id] = value;
  }
  if (id < 16) {
    var value = vec2i(128);
    if (has_left) {
      value = vec2i(vec2u(recon[luma_at + id * LUMA - 1], recon[select(U_AT, V_AT, id >= 8) + chroma_base + id % 8 * CHROMA - 1]) >> vec2u(24));
    }
    luma[(id + 1) * 32] = value.x;
    chroma[id / 8 * 81 + (id % 8 + 1) * 9] = value.y;
  }
  if (id < 18) {
    var value = 128;
    if (has_top && (id % 9 > 0 || has_left)) {
      let x = mx * 8 + id % 9 - 1;
      value = i32((recon[select(U_AT, V_AT, id >= 9) + (my * 8 - 1) * CHROMA + x / 4] >> (x % 4 * 8)) & 255);
    }
    chroma[id / 9 * 81 + id % 9] = value;
  }
  if (id < 2) { atomicStore(&best[id], 0xffffffff); }
  if (id < 8) { atomicStore(&sums[id], 0); }
  if (id == 0) { atomicStore(&total_4, 0); }
  workgroupBarrier();

  // Clauses 8.3.3 and 8.3.4, what takes a sum over the edges
  if (id < 2) { sum_edges(id, has_left, has_top);
  } else if (id < 4) {
    let c = i32(id) - 2;
    var slope = vec2i(0);
    for (var i = 0; i < 4; i++) { slope += (i + 1) * vec2i(chroma_at(c, 4 + i, -1) - chroma_at(c, 2 - i, -1), chroma_at(c, -1, 4 + i) - chroma_at(c, -1, 2 - i)); }
    plane_chroma[c] = vec3i(16 * (chroma_at(c, -1, 7) + chroma_at(c, 7, -1)), (34 * slope + 32) >> vec2u(6));
  } else if (id < 12) {
    let c = (i32(id) - 4) / 4;
    let p = vec2i(vec2u(id % 2, id / 2 % 2));
    var row = 2;
    var column = 2;
    for (var i = 0; i < 4; i++) { row += chroma_at(c, p.x * 4 + i, -1); column += chroma_at(c, -1, p.y * 4 + i); }
    var value = 128;
    if (has_left && has_top && p.x == p.y) { value = (row + column) >> 3; }
    else if (has_top && (p.x >= p.y || !has_left)) { value = row >> 2; }
    else if (has_left) { value = column >> 2; }
    flat_chroma[id - 4] = value;
  }
  workgroupBarrier();

  // The whole macroblock at once
  // The corner may belong to a macroblock that is not finished, at the start of a chain in a P frame.
  let has_plane = has_left && has_top && (is_key || wave.x > 0 || motion[(mb - COLUMNS - 1) * 4] != NO_VECTOR);
  let is_possible = array<bool, 4>(has_top, has_left, true, has_plane);
  if (is_possible[id / 16]) {
    let p = vec2u(id % 4, id / 4 % 4);
    atomicAdd(&sums[id / 16], satd(subtract(source_block(p), predict_16(id / 16, p))));
  }
  let chroma_order = array<u32, 4>(2, 1, 0, 3); // The modes of chroma have the first three the other way around.
  if (id < 32 && is_possible[chroma_order[id / 8]]) {
    let p = vec2u(id % 2, id / 2 % 2);
    atomicAdd(&sums[4 + id / 8], satd(subtract(source_chroma_block(id / 4 % 2, p), predict_chroma(id / 8, id / 4 % 2, p))));
  }

  // Every 4x4 block by itself. Those with the same x + 2y are independent, so there are 10 steps
  // of one or two blocks, and an invocation for each mode of both.
  let left_modes = select(vec2u(0x22222222), vec2u(blocks[(mb - u32(has_left)) * BLOCK + MODES], blocks[(mb - u32(has_left)) * BLOCK + MODES + 1]), has_left);
  let above = mb - select(0u, COLUMNS, has_top);
  let top_modes = select(vec2u(0x22222222), vec2u(blocks[above * BLOCK + MODES], blocks[above * BLOCK + MODES + 1]), has_top);
  let bits = 15 + frame.qp / 6;
  let mode = id % 9;
  let pixels = vec4u(PIXELS[mode * 4], PIXELS[mode * 4 + 1], PIXELS[mode * 4 + 2], PIXELS[mode * 4 + 3]);
  for (var step = 0u; step < 10 && is_key; step++) {
    let first_x = select(2 + step % 2, step, step < 4);
    let corner = vec2u(first_x, (step - first_x) / 2);
    let is_double = step > 1 && step < 8;
    // The 40 values of each block, three by an invocation, and the last one of each by two others
    if (id < select(13u, 26u, is_double) || id == 32 || (id == 33 && is_double)) {
      let is_second = id == 33 || (id >= 13 && id < 26);
      let p = select(corner, vec2u(corner.x - 2, corner.y + 1), is_second);
      let q = vec2i(p) * 4;
      let base = select(0u, 40u, is_second);
      if (id < 26) {
        let b = block_number(p);
        let has_right = select(b != 3 && b != 7 && b != 11 && b != 13 && b != 15, has_corner, b == 5);
        let k = i32(id % 13);
        let value = edge(q, k, has_right);
        let next = edge(q, k + 1, has_right);
        values[base + id % 13] = value;
        values[base + id % 13 + 13] = (value + next + 1) >> 1;
        values[base + id % 13 + 26] = (edge(q, k - 1, has_right) + 2 * value + next + 2) >> 2;
      } else {
        let left = has_left || p.x > 0;
        let top = has_top || p.y > 0;
        let column = at(q.x - 1, q.y) + at(q.x - 1, q.y + 1) + at(q.x - 1, q.y + 2) + at(q.x - 1, q.y + 3);
        let row = at(q.x, q.y - 1) + at(q.x + 1, q.y - 1) + at(q.x + 2, q.y - 1) + at(q.x + 3, q.y - 1);
        values[base + 39] = select(select(128, (column + 2) >> 2, left), select((row + 2) >> 2, (row + column + 4) >> 3, left), top);
      }
    }
    workgroupBarrier();

    let slot = id / 9;
    let p = select(corner, vec2u(corner.x - 2, corner.y + 1), slot == 1);
    let b = block_number(p);
    let left = has_left || p.x > 0;
    let top = has_top || p.y > 0;
    let is_used = (slot == 0 || (slot == 1 && is_double)) && (mode == 2 || ((top || mode == 1 || mode == 8) && (left || mode == 0 || mode == 3 || mode == 7)));
    var prediction: Block;
    var residual: Block;
    var key = 0u;
    var code = 15u;
    if (is_used) {
      // Clause 8.3.1.1: the smaller mode of the blocks to the left and above
      var expected = 2u;
      if (left && top) {
        let i = block_number(vec2u(3, p.y));
        let j = block_number(vec2u(p.x, 3));
        var a = (left_modes[i / 8] >> (i % 8 * 4)) & 15;
        var c = (top_modes[j / 8] >> (j % 8 * 4)) & 15;
        if (p.x > 0) { a = modes[block_number(vec2u(p.x - 1, p.y))]; }
        if (p.y > 0) { c = modes[block_number(vec2u(p.x, p.y - 1))]; }
        expected = min(a, c);
      }
      if (mode != expected) { code = mode - u32(mode > expected); }
      let base = slot * 40;
      prediction = Block(row_4(base, pixels.x), row_4(base, pixels.y), row_4(base, pixels.z), row_4(base, pixels.w));
      residual = subtract(source_block(p), prediction);
      key = (u32(satd(residual) + i32(frame.lambda * select(4.0, 1.0, mode == expected))) << 4) | mode;
      atomicMin(&best[slot], key);
    }
    workgroupBarrier();
    if (is_used && atomicLoad(&best[slot]) == key) {
      modes[b] = mode;
      codes[b] = code;
      atomicAdd(&total_4, i32(key >> 4));
    }
    let is_working = id < select(4u, 8u, is_double);
    let own = select(corner, vec2u(corner.x - 2, corner.y + 1), id / 4 == 1);
    if (is_working) {
      let chosen = atomicLoad(&best[id / 4]) & 15;
      start_row(id, source[(own.y * 4 + id % 4) * 4 + own.x], row_4(id / 4 * 40, PIXELS[chosen * 4 + id % 4]));
    }
    workgroupBarrier();
    if (id < 2) { atomicStore(&best[id], 0xffffffff); }
    if (is_working) { code_column(id, block_number(own), frame.scale, frame.unscale, bits, false); }
    workgroupBarrier();
    if (is_working) { back_to_columns(id, get_line(id, 1)); }
    workgroupBarrier();
    if (is_working) { store_column(own, id % 4, finish_column(id)); }
    workgroupBarrier();
  }

  if (id == 0) {
    var least = vec2i(1 << 30);
    var chosen = vec2u(0);
    for (var i = 0u; i < 4; i++) {
      let sum = vec2i(atomicLoad(&sums[i]), atomicLoad(&sums[4 + i]) + i32(frame.lambda * f32(min(i * 2 + 1, 5))));
      if (sum.x < least.x && is_possible[i]) { least.x = sum.x; chosen.x = i; }
      if (sum.y < least.y && is_possible[chroma_order[i]]) { least.y = sum.y; chosen.y = i; }
    }
    choice = vec4u(u32(!is_key || least.x <= atomicLoad(&total_4) + i32(frame.lambda * 6)), chosen, 0);
  }
  let chosen = workgroupUniformLoad(&choice);

  if (chosen.x == 1) {
    let p = block_at(id / 4);
    let place = p.y * 4 + p.x;
    start_row(id, source[(p.y * 4 + id % 4) * 4 + p.x], row_16(chosen.y, i32(p.x) * 4, i32(p.y * 4 + id % 4)));
    workgroupBarrier();
    let first = code_column(id, id / 4, frame.scale, frame.unscale, bits, true);
    if (id % 4 == 0) { dc[place] = first; }
    if (id < 16) { modes[id] = 2; }
    workgroupBarrier();
    if (id == 0) {
      var m = hadamard(Block(vec4i(dc[0], dc[1], dc[2], dc[3]), vec4i(dc[4], dc[5], dc[6], dc[7]),
                             vec4i(dc[8], dc[9], dc[10], dc[11]), vec4i(dc[12], dc[13], dc[14], dc[15])));
      let shift = frame.qp / 6;
      for (var i = 0; i < 4; i++) {
        m[i] = quantize_dc((m[i] + select(vec4i(1), vec4i(0), m[i] < vec4i(0))) / 2, frame.scale.x, bits + 1);
        dc_levels[i * 4] = m[i].x; dc_levels[i * 4 + 1] = m[i].y; dc_levels[i * 4 + 2] = m[i].z; dc_levels[i * 4 + 3] = m[i].w;
      }
      m = hadamard(m); // Back to rows
      for (var i = 0; i < 4; i++) {
        var row = m[i] * frame.dc_unscale * 16;
        if (shift >= 6) { row = row << vec4u(shift - 6); } else { row = (row + (1 << (5 - shift))) >> vec4u(6 - shift); }
        dc[i * 4] = row.x; dc[i * 4 + 1] = row.y; dc[i * 4 + 2] = row.z; dc[i * 4 + 3] = row.w;
      }
    }
    workgroupBarrier();
    var row = get_line(id, 1);
    if (id % 4 == 0) { row.x = dc[place]; }
    back_to_columns(id, row);
    workgroupBarrier();
    store_column(p, id % 4, finish_column(id));
    workgroupBarrier();
  }

  // Chroma
  let chroma_bits = 15 + frame.chroma_qp / 6;
  let p = vec2u(id / 4 % 2, id / 8 % 2);
  let plane = id / 16;
  if (id < 32) {
    start_row(id, source_chroma[plane * 16 + (p.y * 4 + id % 4) * 2 + p.x], row_chroma(chosen.z, i32(plane), i32(p.x) * 4, i32(p.y * 4 + id % 4)));
  }
  workgroupBarrier();
  if (id < 32) {
    let first = code_column(id, 16 + id / 4, frame.chroma_scale, frame.chroma_unscale, chroma_bits, true);
    if (id % 4 == 0) { dc[id / 4] = first; }
  }
  workgroupBarrier();
  if (id < 2) {
    let i = id * 4;
    let c = vec4i(dc[i], dc[i + 1], dc[i + 2], dc[i + 3]);
    let t = quantize_dc(vec4i(c.x + c.y + c.z + c.w, c.x - c.y + c.z - c.w, c.x + c.y - c.z - c.w, c.x - c.y - c.z + c.w), frame.chroma_scale.x, chroma_bits + 1);
    let d = (vec4i(t.x + t.y + t.z + t.w, t.x - t.y + t.z - t.w, t.x + t.y - t.z - t.w, t.x - t.y - t.z + t.w) * frame.chroma_unscale.x) >> vec4u(1);
    dc_levels[16 + i] = t.x; dc_levels[17 + i] = t.y; dc_levels[18 + i] = t.z; dc_levels[19 + i] = t.w;
    dc[i] = d.x; dc[i + 1] = d.y; dc[i + 2] = d.z; dc[i + 3] = d.w;
  }
  workgroupBarrier();
  if (id < 32) {
    var row = get_line(id, 1);
    if (id % 4 == 0) { row.x = dc[id / 4]; }
    back_to_columns(id, row);
  }
  workgroupBarrier();
  if (id < 32) {
    let v = finish_column(id);
    let at = plane * 81 + p.y * 36 + p.x * 4 + id % 4 + 10;
    chroma[at] = v.x; chroma[at + 9] = v.y; chroma[at + 18] = v.z; chroma[at + 27] = v.w;
  }
  if (id < 24) { counts[id] = counted[id * 4] + counted[id * 4 + 1] + counted[id * 4 + 2] + counted[id * 4 + 3]; }
  workgroupBarrier();

  // Everything into the buffers
  let i = (id / 4 + 1) * 32 + id % 4 * 4 + 1;
  recon[luma_at + id / 4 * LUMA + id % 4] = pack(vec4i(luma[i], luma[i + 1], luma[i + 2], luma[i + 3]));
  if (id < 32) {
    let j = id / 16 * 81 + (id % 16 / 2 + 1) * 9 + id % 2 * 4 + 1;
    recon[select(U_AT, V_AT, id >= 16) + chroma_base + id % 16 / 2 * CHROMA + id % 2] = pack(vec4i(chroma[j], chroma[j + 1], chroma[j + 2], chroma[j + 3]));
  }
  let out = mb * LEVELS;
  for (var i = id; i < 192; i += 64) {
    if (counts[i / 8] > 0) { levels[out + i] = pack_vector(vec2i(found[i * 2], found[i * 2 + 1])); }
  }
  if (id < 8) { levels[out + LUMA_DC + id] = pack_vector(vec2i(dc_levels[id * 2], dc_levels[id * 2 + 1])); }
  if (id < 4) {
    levels[out + CHROMA_DC + id] = pack_vector(vec2i(dc_levels[16 + id * 2], dc_levels[17 + id * 2]));
    motion[mb * 4 + id] = NO_VECTOR;
  }
  if (id == 0) {
    var pattern = 0u;
    for (var j = 0u; j < 16; j++) { if (counts[j] > 0) { pattern |= 1u << (j / 4); } }
    var flags = INTRA | (chosen.z << 10);
    if (chosen.x == 1) {
      flags |= INTRA_16 | (chosen.y << 8);
      if (pattern > 0) { pattern = 15; }
    }
    var has_some = vec2u(0);
    for (var j = 0; j < 8; j++) { has_some |= vec2u(counts[16 + j], u32(abs(dc_levels[16 + j]))); }
    flags |= pattern | select(select(0u, 16u, has_some.y > 0), 32u, has_some.x > 0);
    let to = mb * BLOCK;
    blocks[to] = flags;
    for (var j = 0u; j < 2; j++) {
      var packed = 0u;
      var coded = 0u;
      for (var k = 0u; k < 8; k++) { packed |= modes[j * 8 + k] << (k * 4); coded |= codes[j * 8 + k] << (k * 4); }
      blocks[to + MODES + j] = packed;
      blocks[to + CODES + j] = coded;
    }
    for (var row = 0u; row < 6; row++) {
      var packed = 0u;
      for (var j = 0u; j < 4; j++) { packed |= counts[select(row * 4 + j, block_number(vec2u(j, row)), row < 4)] << (j * 8); }
      blocks[to + COUNTS + row] = packed;
    }
    blocks[to + RUN] = 0;
  }
}`,
  };

  // ---------------------------------------------------------------------------------------------
  // Motion. Vectors are in quarter pixels, one for each 8x8 block.
  passes.shrink = {
    bindings: ["frame", "picture", "low=", "prints="],
    groups: [Math.ceil((columns + LOW_PAD / 2) / 8), Math.ceil((rows * 4 + LOW_PAD * 2) / 8)],
    code: `${common}
/// A checksum of all pixels behind a word, to tell what has changed
var<private> print: u32;
/// The mean of 4x4 pixels.
fn mean(x: u32, y: u32) -> u32 {
  var sum = 0u;
  for (var i = 0u; i < 4; i++) {
    let word = picture[(y * 4 + i) * LUMA + x];
    sum += (word & 0xff00ff) + ((word >> 8) & 0xff00ff);
    print = (print ^ word) * 16777619;
  }
  return ((sum & 0xffff) + (sum >> 16) + 8) >> 4;
}
@compute @workgroup_size(8, 8) fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= LOW_WORDS || id.y >= LOW_ROWS) { return; }
  let y = u32(clamp(i32(id.y) - LOW_PAD, 0, i32(ROWS) * 4 - 1));
  var word = 0u;
  for (var i = 0; i < 4; i++) {
    let x = u32(clamp(i32(id.x) * 4 + i - LOW_PAD, 0, i32(COLUMNS) * 4 - 1));
    word |= mean(x, y) << u32(i * 8);
  }
  let at = (frame.low * LOW_ROWS + id.y) * LOW_WORDS + id.x;
  low[at] = word;
  prints[at] = print;
}`,
  };

  // Where nothing has changed since the last frame, not even in the macroblocks around, nothing has
  // moved either. All others need a search. (An indirect dispatch has only one dimension here, so
  // that very large pictures do without this.)
  const isListed = count <= 65535;
  const position = (list: string, across: string) =>
    isListed ? `let listed = moving[${list} + number.x];\n  let group = vec2u(listed % ${across}, listed / ${across});` : "let group = number.xy;";
  if (isListed) {
    passes.still = {
      bindings: ["frame", "prints", "search=", "costs=", "moving~"],
      groups: [Math.ceil(count / 64)],
      code: `${common}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let mb = id.x;
  if (mb >= COUNT) { return; }
  let p = vec2u(mb % COLUMNS, mb / COLUMNS);
  // One word for each of its four rows, and those of the macroblocks around it
  let from_word = (LOW_PAD - 4 + p.y * 4) * LOW_WORDS + LOW_PAD / 4 - 1 + p.x;
  let current = frame.low * LOW_ROWS * LOW_WORDS + from_word;
  let previous = (1 - frame.low) * LOW_ROWS * LOW_WORDS + from_word;
  var near = 0u;
  var far = 0u;
  for (var i = 0u; i < 16; i++) {
    let at = i * LOW_WORDS;
    let change = vec4u(prints[current + at], prints[current + at + 1], prints[current + at + 2], prints[current + at + 3])
      ^ vec4u(prints[previous + at], prints[previous + at + 1], prints[previous + at + 2], prints[previous + at + 3]);
    let three = change.x | change.y | change.z;
    if (i < 12) { near |= three; }
    far |= three | change.w;
  }
  if (all(p % 2 == vec2u(0)) && far != 0) {
    atomicStore(&moving[MOVING_SQUARES + atomicAdd(&moving[4], 1)], p.y / 2 * ((COLUMNS + 1) / 2) + p.x / 2);
  }
  if (near != 0) {
    atomicStore(&moving[MOVING + atomicAdd(&moving[0], 1)], mb);
    return;
  }
  for (var i = 0u; i < 4; i++) { search[i * COUNT + mb] = 0; }
  // Only the vector in the middle
  for (var i = 0u; i < 32; i++) { costs[mb * 32 + i] = select(0xffffffffu, 0xffffu, i == 13); }
}`,
    };
  }

  // Tries every vector of up to 64 by 48 pixels on pictures of a quarter of the size, for four
  // macroblocks at a time.
  passes.coarse = {
    bindings: ["frame", "low", "search=", "moving"],
    groups: [Math.ceil(columns / 2), Math.ceil(rows / 2)],
    code: `${common}
var<workgroup> mine: array<u32, 16>;
var<workgroup> there: array<u32, 341>;
var<workgroup> best: atomic<u32>;
var<workgroup> first: u32;

/// Compares 8x8 pixels. The vector counts from (-16, -12) on.
fn examine(place: vec2u) {
  let shift = place.x % 4 * 8;
  var sum = 0;
  for (var row = 0u; row < 8; row++) {
    let at = (place.y + row) * 11 + place.x / 4;
    var a = there[at];
    var b = there[at + 1];
    if (shift > 0) {
      a = (a >> shift) | (b << (32 - shift));
      b = (b >> shift) | (there[at + 2] << (32 - shift));
    }
    let d = abs(unpack(a) - unpack(mine[row * 2])) + abs(unpack(b) - unpack(mine[row * 2 + 1]));
    sum += d.x + d.y + d.z + d.w;
  }
  let cost = u32(f32(sum * 4) + frame.lambda * vector_bits((vec2i(place) - vec2i(16, 12)) * 16));
  atomicMin(&best, (cost << 10) | (place.y * 32 + place.x));
}

@compute @workgroup_size(64) fn main(@builtin(workgroup_id) number: vec3u, @builtin(local_invocation_index) id: u32) {
  ${position("MOVING_SQUARES", "((COLUMNS + 1) / 2)")}
  // The macroblocks start 20 pixels right and down of this, which is the padding.
  let origin = group.y * 8 * LOW_WORDS + group.x * 2;
  let current = frame.low * LOW_ROWS * LOW_WORDS + origin;
  let previous = (1 - frame.low) * LOW_ROWS * LOW_WORDS + origin;
  if (id < 16) { mine[id] = low[current + (20 + id / 2) * LOW_WORDS + 5 + id % 2]; }
  for (var i = id; i < 341; i += 64) { there[i] = low[previous + (8 + i / 11) * LOW_WORDS + 1 + i % 11]; }
  if (id == 0) { atomicStore(&best, 0xffffffff); }
  workgroupBarrier();

  // Every second vector in both directions, and then those around the best one
  for (var i = id; i < 384; i += 64) { examine(vec2u(i % 16 * 2 + i / 16 % 2, i / 16)); }
  workgroupBarrier();
  if (id == 0) { first = atomicLoad(&best) & 1023; }
  let middle = workgroupUniformLoad(&first);
  let v = vec2i(vec2u(middle % 32, middle / 32)) + vec2i(vec2u(id % 8, id / 8)) - 3;
  if (all(v >= vec2i(0)) && all(v < vec2i(32, 24))) { examine(vec2u(v)); }
  workgroupBarrier();
  let mb = group.xy * 2 + vec2u(id % 2, id / 2);
  if (id < 4 && all(mb < size)) {
    let i = atomicLoad(&best) & 1023;
    search[mb.y * COLUMNS + mb.x] = pack_vector(vec2i(i32(i % 32) - 16, i32(i / 32) - 12) * 4);
  }
}`,
  };

  const vectors = `
/// A vector in full pixels, from one of the lists in \`search\`.
fn vector_at(list: u32, p: vec2i) -> vec2i {
  let q = vec2u(clamp(p, vec2i(0), vec2i(size) - 1));
  return unpack_vector(search[list * COUNT + q.y * COLUMNS + q.x]);
}`;

  // Compares some likely vectors at full resolution: first those of the search before and of the
  // last frame, and then twice those of the neighbors, so that good ones spread.
  passes.spread = {
    bindings: ["frame", "wave", "picture", "reference", "motion", "search=", "moving"],
    groups: [columns, rows],
    code: `${common}${vectors}
var<workgroup> sums: array<atomic<i32>, 16>;
var<workgroup> best: atomic<u32>;
const NEAR = array<vec2i, 16>(vec2i(0), vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1), vec2i(1, -1), vec2i(-1, 1), vec2i(1, 1),
  vec2i(-1, -1), vec2i(-2, 0), vec2i(2, 0), vec2i(0, -2), vec2i(0, 2), vec2i(3, 1), vec2i(-3, -1), vec2i(0, 0));

/// The vector of the last frame, in full pixels.
fn last_at(p: vec2i) -> vec2i {
  let q = vec2u(clamp(p, vec2i(0), vec2i(size) - 1));
  let word = motion[(q.y * COLUMNS + q.x) * 4];
  return select((unpack_vector(word) + 2) >> vec2u(2), vec2i(0), word == NO_VECTOR);
}
fn likely(i: u32, mb: vec2i) -> vec2i {
  var v = vec2i(0);
  if (i < 15) {
    if (wave.x > 0 || i < 7) { v = vector_at(wave.x, mb + NEAR[i]); } else { v = last_at(mb + NEAR[i - 7]); }
  }
  return limit(v, mb);
}

@compute @workgroup_size(64) fn main(@builtin(workgroup_id) number: vec3u, @builtin(local_invocation_index) id: u32) {
  ${position("MOVING", "COLUMNS")}
  let mb = vec2i(group.xy);
  // Every fourth row will do in the first round, and then every second, of which an invocation has two.
  let stride = select(2u, 4u, wave.x == 0);
  let p = mb * 16 + likely(id / 4, mb) + PAD;
  let x = u32(p.x);
  let shift = x % 4 * 8;
  var sum = vec4f(0);
  for (var row = id % 4 * 4 + stride / 4; row < id % 4 * 4 + 4; row += stride) {
    let at = (u32(p.y) + row) * REF_LUMA + x / 4;
    let own = (group.y * 16 + row) * LUMA + group.x * 4;
    var a = reference[at];
    for (var i = 0u; i < 4; i++) {
      let b = reference[at + i + 1];
      sum += abs(vec4f(unpack(select((a >> shift) | (b << (32 - shift)), a, shift == 0))) - vec4f(unpack(picture[own + i])));
      a = b;
    }
  }
  atomicAdd(&sums[id / 4], i32(sum.x + sum.y + sum.z + sum.w));
  if (id == 0) { atomicStore(&best, 0xffffffff); }
  workgroupBarrier();
  if (id < 16) {
    let guess = median(vector_at(wave.x, mb + vec2i(-1, 0)), vector_at(wave.x, mb + vec2i(0, -1)), vector_at(wave.x, mb + vec2i(1, -1)));
    let cost = f32(stride) * f32(atomicLoad(&sums[id])) + frame.lambda * vector_bits((likely(id, mb) - guess) * 4);
    atomicMin(&best, (u32(cost * 16) << 4) | id);
  }
  workgroupBarrier();
  if (id == 0) { search[(wave.x + 1) * COUNT + group.y * COLUMNS + group.x] = pack_vector(likely(atomicLoad(&best) & 15, mb)); }
}`,
  };

  // The error of the 64 vectors around the best one so far: 3 to the left and above, and 4 on the other sides.
  passes.search = {
    bindings: ["frame", "picture", "reference", "search=", "costs=", "moving"],
    groups: [columns, rows],
    code: `${common}${vectors}
var<workgroup> results: array<u32, 64>;
var<workgroup> pixels: array<u32, 64>;
// 23 rows of the reference, starting at each of the 8 columns.
var<workgroup> rows: array<vec4u, 184>;
@compute @workgroup_size(64) fn main(@builtin(workgroup_id) number: vec3u, @builtin(local_invocation_index) id: u32) {
  ${position("MOVING", "COLUMNS")}
  let mb = vec2i(group.xy);
  let best = vector_at(3, mb);
  pixels[id] = picture[(group.y * 16 + id / 4) * LUMA + group.x * 4 + id % 4];
  let corner = vec2u(mb * 16 + best + PAD - 3);
  for (var i = id; i < 184; i += 64) {
    let x = corner.x + i % 8;
    let at = (corner.y + i / 8) * REF_LUMA + x / 4;
    let shift = x % 4 * 8;
    let last = vec3u(reference[at + 1], reference[at + 2], reference[at + 3]);
    rows[i] = (vec4u(reference[at], last) >> vec4u(shift)) | ((vec4u(last, reference[at + 4]) << vec4u(8)) << vec4u(24 - shift));
  }
  workgroupBarrier();
  let v = best + vec2i(i32(id % 8), i32(id / 8)) - 3;
  results[id] = 65535;
  if (all(limit(v, mb) == v)) {
    var sum = vec4i(0);
    for (var y = 0u; y < 16; y++) {
      let row = rows[id + y * 8];
      sum += abs(unpack(row.x) - unpack(pixels[y * 4])) + abs(unpack(row.y) - unpack(pixels[y * 4 + 1])) + abs(unpack(row.z) - unpack(pixels[y * 4 + 2])) + abs(unpack(row.w) - unpack(pixels[y * 4 + 3]));
    }
    results[id] = min(u32(sum.x + sum.y + sum.z + sum.w), 65535);
  }
  workgroupBarrier();
  let at = group.y * COLUMNS + group.x;
  if (id < 32) { costs[at * 32 + id] = results[id * 2] | (results[id * 2 + 1] << 16); }
  if (id == 0) {
    search[COUNT + at] = pack_vector(best * 4);
    search[COUNT * 2 + at] = pack_vector(best * 4);
  }
}`,
  };

  /** The filter for half pixels (clause 8.4.2.2.1), and what it gives for four pixels in a row, from nine around them. */
  const taps = `
fn tap(a: vec4i, b: vec4i, c: vec4i, d: vec4i, e: vec4i, f: vec4i) -> vec4i { return a - 5 * (b + e) + 20 * (c + d) + f; }
fn tap_across(two: vec2i, four: vec4i, three: vec3i) -> vec4i {
  return tap(vec4i(two, four.xy), vec4i(two.y, four.xyz), four, vec4i(four.yzw, three.x), vec4i(four.zw, three.xy), vec4i(four.w, three));
}`;

  // Interpolates around the best vector, and tries the quarter pixels near it,
  // with offsets like those of `search`.
  passes.refine = {
    bindings: ["frame", "picture", "reference", "search=", "costs=", "moving"],
    groups: [columns, rows],
    code: `${common}${taps}
var<workgroup> source: array<vec4u, 16>;
// 28x23 pixels from (-5, -3) on. After them, what lies half a pixel right, down, and both, for
// 20x18 pixels from (-1, -1) on.
var<workgroup> planes: array<u32, 431>;
// First the sums across, before they are rounded, for the half pixels to the right and for both.
// Then 18 rows of 16 pixels each, for the ten ways to start one of these planes that the vectors need:
// at -1, 0 and 1, half a pixel later at -1 and 0, and the same again for half a pixel down.
var<workgroup> rows: array<vec4u, 180>;
const COPIES = array<vec2u, 10>(vec2u(15, 0), vec2u(15, 8), vec2u(15, 16), vec2u(161, 0), vec2u(161, 8),
  vec2u(251, 0), vec2u(251, 8), vec2u(251, 16), vec2u(341, 0), vec2u(341, 8));
/// Of the vectors tried so far, in 8ths, and more than 0.
var<workgroup> results: array<atomic<u32>, 64>;
var<workgroup> best: atomic<u32>;
var<workgroup> middle: u32;
const NEAR = array<vec2i, 16>(vec2i(-1, -1), vec2i(0, -1), vec2i(1, -1), vec2i(-1, 0), vec2i(1, 0), vec2i(-1, 1), vec2i(0, 1), vec2i(1, 1),
  vec2i(-2, -1), vec2i(-1, -2), vec2i(1, -2), vec2i(2, -1), vec2i(-2, 1), vec2i(-1, 2), vec2i(1, 2), vec2i(2, 1));

// The differences of a row, for four blocks at once. Every number holds two of them: one plus
// 65536 times the other, which stays true through sums and differences.
struct Row { even: vec4i, odd: vec4i }
fn row(y: u32, first: vec2u) -> Row {
  const LOW = vec4u(0x00ff00ff);
  let a = rows[first.x + y];
  let b = rows[first.y + y];
  let mean = (a | b) - (((a ^ b) >> vec4u(1)) & vec4u(0x7f7f7f7f));
  let s = source[y];
  return Row(vec4i((s & LOW) - (mean & LOW)), vec4i(((s >> vec4u(8)) & LOW) - ((mean >> vec4u(8)) & LOW)));
}
// The last step of the transform gives a + b and a - b for every pair. So the sum of its absolute
// values is twice the larger of |a| and |b|, and that of its squares twice a * a + b * b.
struct Tally { most: vec4f, squares: vec4f }
fn tally(t: ptr<function, Tally>, even: vec4i, odd: vec4i) {
  let v = even + odd;
  let w = even - odd;
  let a = vec4f((v << vec4u(16)) >> vec4u(16));
  let b = vec4f((v + 32768) >> vec4u(16));
  let c = vec4f((w << vec4u(16)) >> vec4u(16));
  let d = vec4f((w + 32768) >> vec4u(16));
  (*t).most += max(abs(a), abs(b)) + max(abs(c), abs(d));
  (*t).squares += a * a + b * b + c * c + d * d;
}

fn across(i: u32) -> vec4i { return bitcast<vec4i>(rows[i]); }
fn vector_near(p: vec2i) -> vec2i {
  let q = vec2u(clamp(p, vec2i(0), vec2i(size) - 1));
  return unpack_vector(search[COUNT * 2 + q.y * COLUMNS + q.x]);
}
/// Adds the cost of four blocks next to each other.
fn examine(place: vec2u, y: u32) {
  // A pixel is the mean of two samples, which are the same one at even positions. Of a sample are
  // needed its plane, and its distance from the first whole pixel.
  let offset = place + 1;
  let fraction = offset % 4;
  let start = offset / 4;
  let odd = fraction % 2 == vec2u(1);
  let next = vec2u(fraction == vec2u(3));
  let half = fraction / 2;
  var a = vec4u(half, 0, 0);
  var b = a;
  if (odd.x && odd.y) { a = vec4u(1, 0, 0, next.y); b = vec4u(0, 1, next.x, 0); }
  else if (odd.x) { a = vec4u(0, half.y, next.x, 0); b = vec4u(1, half.y, 0, 0); }
  else if (odd.y) { a = vec4u(half.x, 0, 0, next.y); b = vec4u(half.x, 1, 0, 0); }
  // The first of the copies of a plane, the one of this column, and its row
  let copy = vec2u(a.x * 3 + a.y * 5, b.x * 3 + b.y * 5) + start.x + vec2u(a.z, b.z);
  let first = copy * 18 + start.y + vec2u(a.w, b.w);

  let p = row(y, first);
  let q = row(y + 1, first);
  let r = row(y + 2, first);
  let s = row(y + 3, first);
  var t = Tally();
  tally(&t, p.even + q.even + r.even + s.even, p.odd + q.odd + r.odd + s.odd);
  tally(&t, p.even + q.even - r.even - s.even, p.odd + q.odd - r.odd - s.odd);
  tally(&t, p.even - q.even - r.even + s.even, p.odd - q.odd - r.odd + s.odd);
  tally(&t, p.even - q.even + r.even - s.even, p.odd - q.odd + r.odd - s.odd);
  // What it costs to code the difference, or to leave it, whichever is less
  let sum = min(t.squares / (8 * 0.5 * frame.lambda), t.most + 2 * frame.lambda);
  atomicAdd(&results[place.y * 8 + place.x], u32((sum.x + sum.y + sum.z + sum.w) * 8) + 1);
}

@compute @workgroup_size(64) fn main(@builtin(workgroup_id) number: vec3u, @builtin(local_invocation_index) id: u32) {
  ${position("MOVING", "COLUMNS")}
  let mb = group.y * COLUMNS + group.x;
  let center = unpack_vector(search[COUNT * 2 + mb]) >> vec2u(2);
  if (id < 16) {
    let at = (group.y * 16 + id) * LUMA + group.x * 4;
    source[id] = vec4u(picture[at], picture[at + 1], picture[at + 2], picture[at + 3]);
  }
  let corner = vec2u(vec2i(group.xy) * 16 + center + PAD - vec2i(5, 3));
  let skew = corner.x % 4 * 8;
  for (var i = id; i < 161; i += 64) {
    let at = (corner.y + i / 7) * REF_LUMA + corner.x / 4 + i % 7;
    if (skew == 0) { planes[i] = reference[at]; }
    else { planes[i] = (reference[at] >> skew) | (reference[at + 1] << (32 - skew)); }
  }
  workgroupBarrier();
  for (var i = id; i < 115; i += 64) {
    let at = i / 5 * 7 + i % 5;
    rows[i] = bitcast<vec4u>(tap_across(unpack(planes[at]).zw, unpack(planes[at + 1]), unpack(planes[at + 2]).xyz));
  }
  workgroupBarrier();
  for (var i = id; i < 90; i += 64) {
    let at = i / 5 * 7 + i % 5 + 1;
    let down = tap(unpack(planes[at]), unpack(planes[at + 7]), unpack(planes[at + 14]), unpack(planes[at + 21]), unpack(planes[at + 28]), unpack(planes[at + 35]));
    planes[161 + i] = pack((across(i + 10) + 16) >> vec4u(5));
    planes[251 + i] = pack((down + 16) >> vec4u(5));
    planes[341 + i] = pack((tap(across(i), across(i + 5), across(i + 10), across(i + 15), across(i + 20), across(i + 25)) + 512) >> vec4u(10));
  }
  workgroupBarrier();

  for (var i = id; i < 180; i += 64) {
    let copy = COPIES[i / 18];
    let at = copy.x + i % 18 * select(5u, 7u, i < 54);
    let last = vec3u(planes[at + 1], planes[at + 2], planes[at + 3]);
    // In two steps, as a shift by 32 bits is one by 0.
    rows[i] = (vec4u(planes[at], last) >> vec4u(copy.y)) | ((vec4u(last, planes[at + 4]) << vec4u(8)) << vec4u(24 - copy.y));
  }
  workgroupBarrier();

  // Half pixels first, where the vector counts too, and then the quarter pixels around the best one.
  // Four invocations share a vector.
  examine(vec2u(id % 4, id / 4 % 4) * 2 + 1, id / 16 * 4);
  if (id == 0) { atomicStore(&best, 0xffffffff); }
  workgroupBarrier();
  if (id < 16) {
    let place = vec2u(id % 4, id / 4) * 2 + 1;
    let p = vec2i(group.xy);
    let guess = median(vector_near(p + vec2i(-1, 0)), vector_near(p + vec2i(0, -1)), vector_near(p + vec2i(1, -1)));
    let cost = f32(atomicLoad(&results[place.y * 8 + place.x])) + 8 * 0.8 * frame.lambda * vector_bits(center * 4 + vec2i(place) - 3 - guess);
    atomicMin(&best, (u32(cost) << 4) | id);
  }
  workgroupBarrier();
  if (id == 0) { middle = atomicLoad(&best) & 15; }
  let half_place = workgroupUniformLoad(&middle);
  let place = vec2i(vec2u(half_place % 4, half_place / 4)) * 2 + 1 + NEAR[id % 16];
  if (all(place >= vec2i(0)) && all(place < vec2i(8))) { examine(vec2u(place), id / 16 * 4); }
  workgroupBarrier();
  if (id < 32) {
    let pair = vec2u(atomicLoad(&results[id * 2]), atomicLoad(&results[id * 2 + 1]));
    let cost = select(min(pair / 8, vec2u(65535)), vec2u(65535), pair == vec2u(0));
    costs[mb * 32 + id] = cost.x | (cost.y << 16);
  }
  if (id == 0) { search[COUNT + mb] = pack_vector(center * 4); }
}`,
  };

  // Chooses among the 64 vectors that the pass before has tried, so that the vectors take few bits:
  // the difference of each is coded from the median of the ones to the left, above, and above to
  // the right. A macroblock considers its own bits and those of all that depend on it. Those with
  // the same x + 3y modulo 5 do not depend on each other, and choose at the same time. The first 5
  // steps are about full pixels, and from step 10 on it is known which macroblocks are intra.
  passes.settle = {
    bindings: ["frame", "wave", "search=", "costs", "motion="],
    groups: [Math.ceil((Math.ceil(columns / 5) * rows) / 64)],
    code: `${common}
const SHARE = ${Math.ceil(columns / 5)}u;
fn at(p: vec2i) -> vec2i {
  if (p.x < 0 || p.y < 0 || p.x >= i32(COLUMNS) || p.y >= i32(ROWS)) { return vec2i(0); }
  let mb = u32(p.y) * COLUMNS + u32(p.x);
  return unpack_vector(search[COUNT * 2 + mb]);
}
fn expected(a: vec2i, b: vec2i, c: vec2i, y: i32) -> vec2i {
  if (y == 0) { return a; }
  return median(a, b, c);
}
// What macroblocks around this one have, and between what limits their medians follow its vector.
// Everything is the same for both directions, so the 64 vectors only take 8 + 8 steps.
struct Around { own: vec2i, right: vec2i, right_low: vec2i, right_high: vec2i, below: vec2i, below_low: vec2i, below_high: vec2i, aside: vec2i, aside_low: vec2i, aside_high: vec2i, exists: vec3f }
fn bits_of(v: vec4i) -> vec4f { return vec4f(3 + 2 * firstLeadingBit(abs(v))); }
fn rate(a: Around, d: u32, v: vec4i) -> vec4f {
  return bits_of(v - a.own[d])
    + a.exists.x * bits_of(a.right[d] - clamp(v, vec4i(a.right_low[d]), vec4i(a.right_high[d])))
    + a.exists.y * bits_of(a.below[d] - clamp(v, vec4i(a.below_low[d]), vec4i(a.below_high[d])))
    + a.exists.z * bits_of(a.aside[d] - clamp(v, vec4i(a.aside_low[d]), vec4i(a.aside_high[d])));
}
fn halves(at: u32) -> vec4u { return vec4u(costs[at] & 0xffff, costs[at] >> 16, costs[at + 1] & 0xffff, costs[at + 1] >> 16); }

@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let y = id.x / SHARE;
  let x = id.x % SHARE * 5 + (wave.x + y * 2) % 5;
  if (y >= ROWS || x >= COLUMNS) { return; }
  let p = vec2i(vec2u(x, y));
  let mb = y * COLUMNS + x;
  if (wave.x >= 10 && motion[mb * 4] == NO_VECTOR) { return; }
  let step = select(1, 4, wave.x < 5);
  let first = unpack_vector(search[COUNT + mb]) - 3 * step;

  let left = at(p + vec2i(-1, 0));
  let above = at(p + vec2i(0, -1));
  let is_last = x + 1 == COLUMNS;
  let own = expected(left, above, at(p + select(vec2i(1, -1), vec2i(-1, -1), is_last)), p.y);
  let is_still = x == 0 || y == 0 || all(left == vec2i(0)) || all(above == vec2i(0));
  let skipped = select(own, vec2i(0), is_still);
  let right = at(p + vec2i(1, 0));
  let aside = at(p + vec2i(-1, 1));
  let right_b = at(p + vec2i(1, -1));
  let right_c = at(p + select(vec2i(2, -1), vec2i(0, -1), x + 2 >= COLUMNS));
  let below_c = select(right, left, is_last);
  let aside_a = at(p + vec2i(-2, 1));
  let far = vec2i(select(0, 65536, y == 0));
  let around = Around(own, right, min(right_b, right_c) - far, max(right_b, right_c) + far,
    at(p + vec2i(0, 1)), min(aside, below_c), max(aside, below_c), aside, min(aside_a, left), max(aside_a, left),
    vec3f(f32(!is_last), f32(y + 1 < ROWS), f32(y + 1 < ROWS && x > 0)));

  const PLACES = vec4i(0, 1, 2, 3);
  let weight = frame.lambda * 0.8;
  let low_x = rate(around, 0, first.x + PLACES * step);
  let high_x = rate(around, 0, first.x + (PLACES + 4) * step);
  let low_y = rate(around, 1, first.y + PLACES * step);
  let high_y = rate(around, 1, first.y + (PLACES + 4) * step);
  var least = 1e9;
  var best = 27u; // The middle
  for (var row = 0u; row < 8; row++) {
    let a = halves(mb * 32 + row * 4);
    let b = halves(mb * 32 + row * 4 + 2);
    let bits = select(high_y[row % 4], low_y[row % 4], row < 4) + 3;
    let low = select(vec4f(a) + weight * (low_x + bits), vec4f(1e9), a == vec4u(65535));
    let high = select(vec4f(b) + weight * (high_x + bits), vec4f(1e9), b == vec4u(65535));
    let half = min(low, high);
    let most = min(min(half.x, half.y), min(half.z, half.w));
    if (most < least) {
      least = most;
      let is_low = low == vec4f(most);
      let is_high = high == vec4f(most);
      best = row * 8 + select(select(select(select(select(select(select(7u, 6u, is_high.z), 5u, is_high.y), 4u, is_high.x), 3u, is_low.w), 2u, is_low.z), 1u, is_low.y), 0u, is_low.x);
    }
  }
  // A macroblock without a difference is skipped if nothing else is left, which takes one bit.
  let place = (skipped - first) / step;
  if (all(place >= vec2i(0)) && all(place < vec2i(8)) && all(place * step == skipped - first)) {
    let i = u32(place.y * 8 + place.x);
    let cost = (costs[mb * 32 + i / 2] >> (i % 2 * 16)) & 0xffff;
    let bits = select(high_x, low_x, place.x < 4)[place.x % 4] + select(high_y, low_y, place.y < 4)[place.y % 4] - vector_bits(skipped - own) + 1;
    if (cost != 65535 && f32(cost) + weight * bits < least) { best = i; }
  }
  let v = pack_vector(first + vec2i(vec2u(best % 8, best / 8)) * step);
  search[COUNT * 2 + mb] = v;
  for (var i = 0u; i < 4; i++) { motion[mb * 4 + i] = v; }
}`,
  };

  // Marks macroblocks that look cheaper without motion, judging by the pixels of the picture itself.
  passes.pick = {
    bindings: ["frame", "picture", "search=", "costs", "motion=", "todo~", "moving"],
    groups: [columns, rows],
    code: `${common}${transform}${whole}
var<workgroup> sums: array<atomic<i32>, 4>;
// From the last pixel to the left upwards, and then along the row above
var<workgroup> edges: array<i32, 33>;
fn at(x: i32, y: i32) -> i32 { return edges[select(17 + x, 15 - y, x < 0)]; }
@compute @workgroup_size(64) fn main(@builtin(workgroup_id) number: vec3u, @builtin(local_invocation_index) id: u32) {
  ${position("MOVING", "COLUMNS")}
  let mb = group.y * COLUMNS + group.x;
  let luma_at = group.y * 16 * LUMA + group.x * 4;
  let has_left = group.x > 0;
  let has_top = group.y > 0;
  let step = (group.x + group.y + CHAIN - frame.low) % CHAIN;
  if (step == CHAIN - 1) { return; } // Never intra, to end the chains.
  source[id] = picture[luma_at + id / 4 * LUMA + id % 4];
  if (id < 17 && has_top && (id > 0 || has_left)) {
    let x = group.x * 16 + id - 1;
    edges[16 + id] = i32((picture[(group.y * 16 - 1) * LUMA + x / 4] >> (x % 4 * 8)) & 255);
  }
  if (id < 16 && has_left) { edges[15 - id] = i32(picture[luma_at + id * LUMA - 1] >> 24); }
  workgroupBarrier();
  if (id < 2) { sum_edges(id, has_left, has_top); }
  workgroupBarrier();
  let is_possible = array<bool, 4>(has_top, has_left, true, has_left && has_top);
  let p = vec2u(id % 4, id / 4 % 4);
  if (is_possible[id / 16]) { atomicAdd(&sums[id / 16], satd(subtract(source_block(p), predict_16(id / 16, p)))); }
  workgroupBarrier();
  if (id == 0) {
    var least = 1 << 30;
    for (var i = 0; i < 4; i++) { if (is_possible[i]) { least = min(least, atomicLoad(&sums[i])); } }
    let v = unpack_vector(search[COUNT * 2 + mb]);
    let i = v - unpack_vector(search[COUNT + mb]) + 3;
    let place = u32(i.y * 8 + i.x);
    let inter = i32((costs[mb * 32 + place / 2] >> (place % 2 * 16)) & 0xffff);
    // What is left after the prediction usually costs more than after motion.
    if (f32(least) * 0.95 + frame.lambda * 6 < f32(inter)) {
      for (var j = 0u; j < 4; j++) { motion[mb * 4 + j] = NO_VECTOR; }
      search[COUNT * 2 + mb] = 0; // Which is what it counts as for the vectors around it
      atomicStore(&todo[TODO + step * PER_CHAIN + atomicAdd(&todo[step * 4], 1)], mb);
    }
  }
}`,
  };

  // ---------------------------------------------------------------------------------------------
  // The residual of P frames. Every block is predicted and quantized by itself; then `decide` looks
  // at whole macroblocks, and `finish` adds what is left to the predictions.
  const quantizer = `
/// Besides the levels, estimates their bits, and how much of the error they remove, in 16ths of the
/// squared step between levels.
var<private> lengths: vec4i;
var<private> gain: vec4f;
var<private> last: vec4i;
fn examine(c: vec4i, level: vec4i, f: vec4i, places: vec4i, bits: u32) {
  let l = abs(level);
  let some = l != vec4i(0);
  lengths += select(vec4i(0), 2 + 2 * firstLeadingBit(l), some);
  gain += vec4f(l) * (vec4f(abs(c) * f) * (2.0 / f32(1u << bits)) - vec4f(l));
  last = max(last, select(vec4i(-1), places, some));
}
fn describe(m: Block, levels: Block, f: vec4i, first: i32, bits: u32) -> u32 {
  let nonzero = count_block(levels);
  if (nonzero == 0) { return 0; }
  lengths = vec4i(0);
  gain = vec4f(0);
  last = vec4i(-1);
  examine(m[0], levels[0], f.xzxz, vec4i(0, 2, 3, 9), bits);
  examine(m[1], levels[1], f.zyzy, vec4i(1, 4, 8, 10), bits);
  examine(m[2], levels[2], f.xzxz, vec4i(5, 7, 11, 14), bits);
  examine(m[3], levels[3], f.zyzy, vec4i(6, 12, 13, 15), bits);
  let zeros = max(max(last.x, last.y), max(last.z, last.w)) + 1 - first - i32(nonzero);
  let total = lengths.x + lengths.y + lengths.z + lengths.w + 2 + zeros / 2;
  return nonzero | (u32(clamp(total, 1, 255)) << 8) | (u32(clamp((gain.x + gain.y + gain.z + gain.w) * 16, 0, 65535)) << 16);
}
fn store(at: u32, m: Block) {
  levels[at] = pack_vector(m[0].xy); levels[at + 1] = pack_vector(m[0].zw);
  levels[at + 2] = pack_vector(m[1].xy); levels[at + 3] = pack_vector(m[1].zw);
  levels[at + 4] = pack_vector(m[2].xy); levels[at + 5] = pack_vector(m[2].zw);
  levels[at + 6] = pack_vector(m[3].xy); levels[at + 7] = pack_vector(m[3].zw);
}`;

  passes.luma = {
    bindings: ["frame", "picture", "reference", "motion", "recon=", "levels="],
    groups: [Math.ceil(count / 4)],
    code: `${common}${transform}${quantizer}${taps}
fn limited(value: vec4i) -> vec4i { return clamp(value, vec4i(0), vec4i(255)); }

@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let mb = id.x / 16;
  if (mb >= COUNT || motion[mb * 4] == NO_VECTOR) { return; }
  let i = id.x % 16;
  let block = block_at(i);
  let p = vec2u(mb % COLUMNS, mb / COLUMNS) * 16 + block * 4;
  let v = unpack_vector(motion[mb * 4 + i / 4]);
  let start = vec2u(vec2i(p) + (v >> vec2u(2)) + PAD - 2);
  let shift = start.x % 4 * 8;
  let f = vec2u(v & vec2i(3));
  let has_next = f == vec2u(3);
  // Nine rows, from the second above the block on: four pixels from the column of the vector on, or
  // from the next one, and what lies half a pixel after each column
  var whole: array<vec4i, 9>;
  var across: array<vec4i, 9>;
  ${each(9, y => `{
    let at = (start.y + ${y}) * REF_LUMA + start.x / 4;
    let words = vec3u(reference[at], reference[at + 1], reference[at + 2]);
    // In two steps, as a shift by 32 bits is one by 0
    let row = (words >> vec3u(shift)) | ((vec3u(words.yz, reference[at + 3]) << vec3u(8)) << vec3u(24 - shift));
    let a = unpack(row.x);
    let b = unpack(row.y);
    across[${y}] = tap_across(a.xy, vec4i(a.zw, b.xy), vec3i(b.zw, i32(row.z & 255)));
    whole[${y}] = select(vec4i(a.zw, b.xy), vec4i(a.w, b.xyz), has_next.x);
  }`)}
  // Clause 8.4.2.2.1: every position is one of these, or the mean of two.
  let at = p.y * LUMA + p.x / 4;
  var residual: Block;
  ${each(4, y => `{
    let near = select(whole[${y + 2}], whole[${y + 3}], has_next.y);
    let right = limited((select(across[${y + 2}], across[${y + 3}], has_next.y) + 16) >> vec4u(5));
    let down = limited((tap(${[0, 1, 2, 3, 4, 5].map(i => `whole[${y + i}]`)}) + 16) >> vec4u(5));
    let middle = limited((tap(${[0, 1, 2, 3, 4, 5].map(i => `across[${y + i}]`)}) + 512) >> vec4u(10));
    var one = select(select(right, middle, f.y == 2 || (f.x == 2 && f.y != 0)), select(down, near, f.y == 0), f.x == 0);
    var other = select(select(down, right, f.x == 2), near, f.x == 0 || f.y == 0);
    if (all(f % 2 == vec2u(0))) { other = one; }
    let prediction = (one + other + 1) >> vec4u(1);
    recon[at + ${y} * LUMA] = pack(prediction);
    residual[${y}] = unpack(picture[at + ${y} * LUMA]) - prediction;
  }`)}
  let bits = 15 + frame.qp / 6;
  let c = forward(residual);
  let found = quantize_block(c, frame.scale, (1 << bits) * 2 / 9, bits);
  let note = describe(c, found, frame.scale, 0, bits);
  levels[mb * LEVELS + NOTES + i] = note;
  if (note != 0) { store(mb * LEVELS + i * 8, found); }
}`,
  };

  passes.chroma = {
    bindings: ["frame", "picture", "reference", "motion", "recon=", "levels="],
    groups: [Math.ceil(count / 8)],
    code: `${common}${transform}${quantizer}
var<workgroup> dc: array<i32, 64>;
// One invocation for each block. The four of a plane follow the vectors of the 8x8 blocks of luma.
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) index: u32) {
  let mb = id.x / 8;
  let plane = id.x / 4 % 2;
  let i = id.x % 4;
  let is_used = mb < COUNT && motion[min(mb, COUNT - 1) * 4] != NO_VECTOR;
  let bits = 15 + frame.chroma_qp / 6;
  let out = mb * LEVELS;
  if (is_used) {
    let p = vec2u(mb % COLUMNS, mb / COLUMNS) * 8 + vec2u(i % 2, i / 2) * 4;
    let v = unpack_vector(motion[mb * 4 + i]);
    let start = vec2u(vec2i(p) + (v >> vec2u(3)) + PAD / 2);
    let f = v & vec2i(7);
    let shift = start.x % 4 * 8;
    let at = select(U_AT, V_AT, plane == 1) + p.y * CHROMA + p.x / 4;
    var residual: Block;
    var above: vec4i;
    for (var y = 0u; y < 5; y++) {
      // Five pixels of the reference, blended across
      let origin_at = select(REF_U, REF_V, plane == 1) + (start.y + y) * REF_CHROMA + start.x / 4;
      let a = reference[origin_at];
      let b = reference[origin_at + 1];
      let near = select((a >> shift) | (b << (32 - shift)), a, shift == 0);
      let far = select(b, (a >> (shift + 8)) | (b << (24 - shift)), shift < 24);
      let row = (8 - f.x) * unpack(near) + f.x * unpack(far);
      if (y > 0) {
        let prediction = ((8 - f.y) * above + f.y * row + 32) >> vec4u(6);
        recon[at + (y - 1) * CHROMA] = pack(prediction);
        residual[y - 1] = unpack(picture[at + (y - 1) * CHROMA]) - prediction;
      }
      above = row;
    }
    var c = forward(residual);
    dc[index] = c[0].x;
    c[0].x = 0;
    let found = quantize_block(c, frame.chroma_scale, (1 << bits) * 2 / 9, bits);
    let slot = 16 + plane * 4 + i;
    let note = describe(c, found, frame.chroma_scale, 1, bits);
    levels[out + NOTES + slot] = note;
    if (note != 0) { store(out + slot * 8, found); }
  }
  workgroupBarrier();
  if (is_used && i == 0) {
    let c = vec4i(dc[index], dc[index + 1], dc[index + 2], dc[index + 3]);
    let t = vec4i(c.x + c.y + c.z + c.w, c.x - c.y + c.z - c.w, c.x + c.y - c.z - c.w, c.x - c.y - c.z + c.w);
    let q = (abs(t) * frame.chroma_scale.x + (2 << bits) / 6) >> vec4u(bits + 1);
    let d = select(q, -q, t < vec4i(0));
    levels[out + CHROMA_DC + plane * 2] = pack_vector(d.xy);
    levels[out + CHROMA_DC + plane * 2 + 1] = pack_vector(d.zw);
    levels[out + NOTES + 24 + plane] = u32(any(q != vec4i(0)));
  }
}`,
  };

  passes.decide = {
    bindings: ["frame", "motion", "levels", "blocks="],
    groups: [Math.ceil(count / 16)],
    code: `${common}
struct Neighbor { vector: vec2i, exists: bool, is_inter: bool }
/// By column and row of 8x8 blocks in the picture.
fn neighbor(p: vec2i) -> Neighbor {
  if (p.x < 0 || p.y < 0 || p.x >= i32(COLUMNS) * 2) { return Neighbor(vec2i(0), false, false); }
  let word = motion[(u32(p.y / 2) * COLUMNS + u32(p.x / 2)) * 4 + u32(p.y % 2 * 2 + p.x % 2)];
  if (word == NO_VECTOR) { return Neighbor(vec2i(0), true, false); }
  return Neighbor(unpack_vector(word), true, true);
}
/// Clause 8.4.1.3, where a and b are the neighbors to the left and above.
fn expected(corner: vec2i, a: Neighbor, b: Neighbor) -> vec2i {
  var c = neighbor(corner + vec2i(2, -1));
  if (!c.exists) { c = neighbor(corner + vec2i(-1, -1)); }
  if (!b.exists && !c.exists && a.exists) { return a.vector; }
  let usable = u32(a.is_inter) + u32(b.is_inter) + u32(c.is_inter);
  if (usable == 1) { return select(select(c.vector, b.vector, b.is_inter), a.vector, a.is_inter); }
  return median(a.vector, b.vector, c.vector);
}

var<workgroup> luma: array<f32, 64>;
var<workgroup> chroma: array<f32, 64>;
var<workgroup> counts: array<u32, 64>;
var<workgroup> chroma_counts: array<u32, 64>;

// Four invocations for each macroblock: one for each 8x8 block of luma, which also looks at two of
// chroma, and packs the counts of a row.
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) index: u32) {
  let mb = id.x / 4;
  let part = id.x % 4;
  let is_inter = mb < COUNT && motion[min(mb, COUNT - 1) * 4] != NO_VECTOR;
  let notes = mb * LEVELS + NOTES;
  // A coefficient has to be worth its bits: 0.85 * 2^((qp - 12) / 3) for each, in 16ths of the
  // squared step, whatever the quantizer.
  let price = 2.2;
  if (is_inter) {
    let at = notes + part * 4;
    let own = vec4u(levels[at], levels[at + 1], levels[at + 2], levels[at + 3]);
    luma[index] = dot(vec4f(own >> vec4u(16)) - price * vec4f(max((own >> vec4u(8)) & vec4u(255), vec4u(1))), vec4f(1));
    let colors = vec2u(levels[notes + 16 + part * 2], levels[notes + 17 + part * 2]);
    chroma[index] = dot(vec2f(colors >> vec2u(16)) * frame.chroma_weight - price * vec2f(max((colors >> vec2u(8)) & vec2u(255), vec2u(1))), vec2f(1));
    chroma_counts[index] = (colors.x & 31) | ((colors.y & 31) << 8);
    var packed = 0u;
    for (var x = 0u; x < 4; x++) { packed |= (levels[notes + block_number(vec2u(x, part))] & 31) << (x * 8); }
    counts[index] = packed;
  }
  workgroupBarrier();
  if (mb >= COUNT || part > 0) { return; }
  let at = mb * BLOCK;
  if (!is_inter) { blocks[at] = INTRA; return; }

  var pattern = 0u;
  var total = -price * 6;
  for (var i = 0u; i < 4; i++) {
    let value = luma[index + i];
    if (value > 0) { pattern |= 1u << i; total += value; }
  }
  if (chroma[index] + chroma[index + 1] + chroma[index + 2] + chroma[index + 3] > 0) { pattern |= 32; }
  else if ((levels[notes + 24] | levels[notes + 25]) != 0) { pattern |= 16; }
  if (total <= 0 && pattern < 16) { pattern = 0; }
  for (var row = 0u; row < 4; row++) {
    let used = pattern >> (row / 2 * 2);
    blocks[at + COUNTS + row] = counts[index + row] & (select(0u, 0xffffu, (used & 1) != 0) | select(0u, 0xffff0000u, (used & 2) != 0));
  }
  for (var plane = 0u; plane < 2; plane++) {
    blocks[at + COUNTS + 4 + plane] = select(0u, chroma_counts[index + plane * 2] | (chroma_counts[index + plane * 2 + 1] << 16), (pattern & 32) != 0);
  }

  let corner = vec2i(i32(mb % COLUMNS), i32(mb / COLUMNS)) * 2;
  let own = unpack_vector(motion[mb * 4]);
  let a = neighbor(corner + vec2i(-1, 0));
  let b = neighbor(corner + vec2i(0, -1));
  let likely = expected(corner, a, b);
  // Clause 8.4.1.1, what a decoder assumes for macroblocks that are skipped
  let is_still = !a.exists || !b.exists || (a.is_inter && all(a.vector == vec2i(0))) || (b.is_inter && all(b.vector == vec2i(0)));
  let is_skipped = pattern == 0 && all(own == select(likely, vec2i(0), is_still));
  blocks[at] = pattern | select(0u, SKIP, is_skipped);
  blocks[at + CODES] = pack_vector(own - likely);
}`,
  };

  passes.finish = {
    bindings: ["frame", "blocks", "levels", "recon="],
    groups: [Math.ceil((count * 24) / 64)],
    code: `${common}${transform}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let mb = id.x / 24;
  if (mb >= COUNT) { return; }
  let i = id.x % 24;
  if ((blocks[mb * BLOCK] & INTRA) != 0) { return; }
  let pattern = blocks[mb * BLOCK] & 63;
  let base = mb * LEVELS;
  let is_luma = i < 16;
  let p = select(vec2u(i % 2, i / 2 % 2), block_at(i), is_luma);
  let word = select(COUNTS + i / 4, COUNTS + p.y, is_luma);
  let is_empty = ((blocks[mb * BLOCK + word] >> (select(i % 4, p.x, is_luma) * 8)) & 255) == 0;
  if (is_empty && (is_luma || pattern < 16)) { return; }

  var c: Block;
  if (!is_empty) {
    let w = base + i * 8;
    c = Block(vec4i(unpack_vector(levels[w]), unpack_vector(levels[w + 1])), vec4i(unpack_vector(levels[w + 2]), unpack_vector(levels[w + 3])),
              vec4i(unpack_vector(levels[w + 4]), unpack_vector(levels[w + 5])), vec4i(unpack_vector(levels[w + 6]), unpack_vector(levels[w + 7])));
    c = unquantize(c, select(frame.chroma_unscale, frame.unscale, is_luma));
  }
  var at = mb / COLUMNS * 16 * LUMA + mb % COLUMNS * 4 + p.y * 4 * LUMA + p.x;
  var stride = LUMA;
  if (!is_luma) {
    let origin_at = base + CHROMA_DC + (i - 16) / 4 * 2;
    let d = vec4i(unpack_vector(levels[origin_at]), unpack_vector(levels[origin_at + 1]));
    let s = select(vec2i(1, 1), vec2i(-1, 1), p.x == 1);
    let t = select(1, -1, p.y == 1);
    c[0][0] = ((d.x + s.x * d.y + t * (d.z + s.x * d.w)) * frame.chroma_unscale.x) >> 1;
    stride = CHROMA;
    at = select(U_AT, V_AT, i >= 20) + mb / COLUMNS * 8 * CHROMA + mb % COLUMNS * 2 + p.y * 4 * CHROMA + p.x;
  }
  let residual = inverse(c);
  for (var y = 0u; y < 4; y++) { recon[at + y * stride] = pack(unpack(recon[at + y * stride]) + residual[y]); }
}`,
  };

  // ---------------------------------------------------------------------------------------------
  // Clause 8.7, the deblocking filter. The standard goes through the macroblocks one by one, and
  // through the vertical edges of each before the horizontal ones. But what a filter does to the
  // pixels after an edge does not depend on pixels that an earlier edge of the same kind changed,
  // other than through the pixel next to the edge. So the order only matters within a few
  // pixels, and every macroblock can be finished by itself, by filtering a window around it that
  // starts 8 pixels before and ends 4 (right) or 8 (below) after it, in the order of the standard.
  // The idea is from "Parallel Deblocking Filtering in MPEG-4 AVC/H.264 on Massively Parallel
  // Architectures" (Pieters et al., 2011).
  // Which edges those are, and which of them can be filtered at the same time, is in deblocking.ts.
  passes.deblock = {
    bindings: ["frame", "tables", "blocks", "motion", "recon", "reference="],
    groups: [columns, rows],
    code: `${common}
// 28x32 pixels from (-8, -8) on, and in each plane of chroma 16x12 from (-4, -2) on.
// Packed, as some GPUs run fewer workgroups at once if they need more memory.
var<workgroup> pixels: array<atomic<u32>, 320>;
// 7x8 blocks from (-2, -2) on: whether they exist (1), are intra (2) or have coefficients (4), in 4 bits each, and their vectors.
var<workgroup> notes: array<atomic<u32>, 7>;
var<workgroup> vectors: array<u32, 56>;
/// Of the edge to the left of every block, then of the one above, in 4 bits each.
var<workgroup> strengths: array<atomic<u32>, 14>;
/// The rounds that have anything to filter, see deblocking.ts, and in bit 15 whether that is an inner edge.
var<workgroup> busy: atomic<u32>;
var<workgroup> todo: u32;

fn strength(p: u32, q: u32, is_outer: bool) -> i32 {
  let a = atomicLoad(&notes[p / 8]) >> (p % 8 * 4);
  let b = atomicLoad(&notes[q / 8]) >> (q % 8 * 4);
  if ((a & b & 1) == 0) { return 0; }
  if (((a | b) & 2) != 0) { return select(3, 4, is_outer); }
  if (((a | b) & 4) != 0) { return 2; }
  return i32(any(abs(unpack_vector(vectors[p]) - unpack_vector(vectors[q])) >= vec2i(4)));
}

/// What comes after an edge, or before it, from the nearest pixel on
struct Side { near: vec4i, far: vec4i }
fn filter_line(p: vec4i, q: vec4i, bs: i32, is_luma: bool) -> Side {
  let edge = select(frame.chroma_edge, frame.luma_edge, is_luma);
  var result = Side(p, q);
  if (abs(p.x - q.x) >= edge.x || abs(p.y - p.x) >= edge.y || abs(q.y - q.x) >= edge.y) { return result; }
  let near_p = is_luma && abs(p.z - p.x) < edge.y;
  let near_q = is_luma && abs(q.z - q.x) < edge.y;
  if (bs < 4) {
    let limit = select(frame.chroma_clip, frame.luma_clip, is_luma)[bs];
    let most = limit + select(1, i32(near_p) + i32(near_q), is_luma);
    let delta = clamp((((q.x - p.x) << 2) + p.y - q.y + 4) >> 3, -most, most);
    result.near.x = clamp(p.x + delta, 0, 255);
    result.far.x = clamp(q.x - delta, 0, 255);
    let mean = (p.x + q.x + 1) >> 1;
    if (near_p) { result.near.y += clamp((p.z + mean - 2 * p.y) >> 1, -limit, limit); }
    if (near_q) { result.far.y += clamp((q.z + mean - 2 * q.y) >> 1, -limit, limit); }
    return result;
  }
  let is_flat = abs(p.x - q.x) < (edge.x >> 2) + 2;
  let sum = p.x + q.x;
  if (is_flat && near_p) {
    result.near = vec4i((p.z + 2 * p.y + 2 * sum + q.y + 4) >> 3, (p.z + p.y + sum + 2) >> 2, (2 * p.w + 3 * p.z + p.y + sum + 4) >> 3, p.w);
  } else { result.near.x = (2 * p.y + p.x + q.y + 2) >> 2; }
  if (is_flat && near_q) {
    result.far = vec4i((q.z + 2 * q.y + 2 * sum + p.y + 4) >> 3, (q.z + q.y + sum + 2) >> 2, (2 * q.w + 3 * q.z + q.y + sum + 4) >> 3, q.w);
  } else { result.far.x = (2 * q.y + q.x + p.y + 2) >> 2; }
  return result;
}

fn load(at: i32) -> u32 { return atomicLoad(&pixels[at]); }
/// Changes some bits of a word, while others may change the rest.
fn change(at: i32, difference: u32) { if (difference != 0) { atomicXor(&pixels[at], difference); } }
/// Filters across an edge, before which there is a new word, or across one below which there is one, \`row\` words after the other.
fn filter_at(pixel: i32, row: i32, is_upright: bool, bs: i32, is_luma: bool) {
  let at = pixel / 4;
  let shift = u32(pixel % 4) * 8;
  var p: vec4u;
  var q: vec4u;
  if (is_upright) {
    p = vec4u(load(at - 1)) >> vec4u(24, 16, 8, 0);
    q = vec4u(load(at)) >> vec4u(0, 8, 16, 24);
  } else {
    p = vec4u(load(at - row), load(at - 2 * row), load(at - 3 * row), load(at - 4 * row)) >> vec4u(shift);
    q = vec4u(load(at), load(at + row), load(at + 2 * row), load(at + 3 * row)) >> vec4u(shift);
  }
  let before = vec4i(p & vec4u(255));
  let after = vec4i(q & vec4u(255));
  let result = filter_line(before, after, bs, is_luma);
  let a = vec3u((result.near ^ before).xyz);
  let b = vec3u((result.far ^ after).xyz);
  if (is_upright) {
    change(at - 1, (a.x << 24) | (a.y << 16) | (a.z << 8));
    change(at, b.x | (b.y << 8) | (b.z << 16));
  } else {
    change(at - row, a.x << shift); change(at - 2 * row, a.y << shift); change(at - 3 * row, a.z << shift);
    change(at, b.x << shift); change(at + row, b.y << shift); change(at + 2 * row, b.z << shift);
  }
}

@compute @workgroup_size(64) fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) index: u32) {
  let mb = vec2i(group.xy);
  let id = i32(index);
  let end = vec2i(size) * 4;
  if (id < 56) {
    let p = mb * 4 + vec2i(id % 7, id / 7) - 2;
    if (p.x >= 0 && p.y >= 0 && p.x < end.x && p.y < end.y) {
      let q = vec2u(p);
      let other = q.y / 4 * COLUMNS + q.x / 4;
      let flags = blocks[other * BLOCK];
      let coefficients = (blocks[other * BLOCK + COUNTS + q.y % 4] >> (q.x % 4 * 8)) & 255;
      atomicOr(&notes[id / 8], (1 | select(0u, 2u, (flags & INTRA) != 0) | select(0u, 4u, coefficients != 0)) << (index % 8 * 4));
      vectors[id] = motion[other * 4 + q.y / 2 % 2 * 2 + q.x / 2 % 2];
    }
  }
  workgroupBarrier();
  for (var i = index; i < 112; i += 64) {
    let mask = tables[${TABLES.deblocking}u + i];
    if (mask == 0) { continue; }
    let q = i % 56;
    let is_outer = select(q / 7, q % 7, i < 56) % 4 == 2;
    let found = strength(q - select(7u, 1u, i < 56), q, is_outer);
    if (found > 0) {
      atomicOr(&strengths[i / 8], u32(found) << (i % 8 * 4));
      atomicOr(&busy, mask | select(1u << 15, 0u, is_outer));
    }
  }
  workgroupBarrier();
  if (id == 0) { todo = atomicLoad(&busy); }
  let found = workgroupUniformLoad(&todo);
  let has_inner = (found & (1 << 15)) != 0;
  let rounds = select(found >> 16, found & 0x7fff, has_inner);
  let parts = select(${TABLES.deblocking + 112 + ROUNDS * 16}u, ${TABLES.deblocking + 112}u, has_inner);
  let luma_to = (group.y * 16 + index / 4 + u32(PAD)) * REF_LUMA + group.x * 4 + index % 4 + u32(PAD) / 4;
  let chroma_to = select(REF_U, REF_V, id >= 16) + (group.y * 8 + index % 16 / 2 + u32(PAD) / 2) * REF_CHROMA + group.x * 2 + index % 2 + u32(PAD) / 8;
  if (rounds == 0) {
    reference[luma_to] = recon[(group.y * 16 + index / 4) * LUMA + group.x * 4 + index % 4];
    if (id < 32) { reference[chroma_to] = recon[select(U_AT, V_AT, id >= 16) + (group.y * 8 + index % 16 / 2) * CHROMA + group.x * 2 + index % 2]; }
    return;
  }

  for (var i = id; i < 320; i += 64) {
    // Words across, pixels down
    let j = i - 224;
    let is_luma = j < 0;
    let p = select(mb * vec2i(2, 8) + vec2i(j % 4 - 1, j % 48 / 4 - 2), mb * vec2i(4, 16) + vec2i(i % 7 - 2, i / 7 - 8), is_luma);
    if (p.x >= 0 && p.y >= 0 && all(p < select(end / vec2i(2, 1) * vec2i(1, 2), end * vec2i(1, 4), is_luma))) {
      atomicStore(&pixels[i], recon[select(select(U_AT, V_AT, j >= 48) + u32(p.y) * CHROMA, u32(p.y) * LUMA, is_luma) + u32(p.x)]);
    }
  }
  workgroupBarrier();

  for (var round = 0u; round < ${ROUNDS}; round++) {
    if (((rounds >> round) & 1) == 0) { continue; }
    let part = tables[parts + round * 16 + index / 4];
    let line = id % 4;
    let is_upright = (part & 2048) == 0;
    // Two lines of chroma belong to a block.
    let is_far = (part & 4096) != 0 && line > 1;
    let edge = (part >> 14) + select(0u, select(1u, 7u, is_upright), is_far);
    let bs = i32((atomicLoad(&strengths[edge / 8]) >> (edge % 8 * 4)) & 15);
    if (bs > 0 && part != 0 && (!is_far || (part & 8192) != 0)) {
      let is_luma = (part & 4096) == 0;
      let row = select(4, 7, is_luma);
      filter_at(i32(part & 2047) + line * select(1, row * 4, is_upright), row, is_upright, bs, is_luma);
    }
    workgroupBarrier();
  }

  reference[luma_to] = load((id / 4 + 8) * 7 + id % 4 + 2);
  if (id < 32) { reference[chroma_to] = load(224 + id / 16 * 48 + (id % 16 / 2 + 2) * 4 + id % 2 + 1); }
}`,
  };

  // Repeats the pixels at the borders of the reference, for vectors that point outside.
  const border = (words: number, lines: number, pad: number) => (lines + pad * 2) * (pad / 2) + pad * 2 * words;
  const lumaBorder = border(columns * 4, rows * 16, PAD);
  const chromaBorder = border(columns * 2, rows * 8, PAD / 2);
  passes.pad = {
    bindings: ["reference="],
    groups: [Math.ceil((lumaBorder + chromaBorder * 2) / 64)],
    code: `${common}
fn extend(i: u32, base: u32, words: u32, lines: u32, pad: u32) {
  let side = pad / 4;
  let stride = words + side * 2;
  // First the columns on both sides, then the rows between them.
  var x = i % (side * 2);
  var y = i / (side * 2);
  let sides = (lines + pad * 2) * side * 2;
  if (i < sides) { if (x >= side) { x += words; } }
  else {
    x = side + (i - sides) % words;
    y = (i - sides) / words;
    if (y >= pad) { y += lines; }
  }
  let row = base + (clamp(y, pad, pad + lines - 1)) * stride;
  var word = reference[row + clamp(x, side, side + words - 1)];
  if (x < side) { word = (word & 255) * 0x1010101; }
  if (x >= side + words) { word = (word >> 24) * 0x1010101; }
  reference[base + y * stride + x] = word;
}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  const LUMA_WORDS = ${lumaBorder}u;
  const CHROMA_WORDS = ${chromaBorder}u;
  if (id.x < LUMA_WORDS) { extend(id.x, 0, LUMA, ROWS * 16, u32(PAD)); }
  else {
    let i = id.x - LUMA_WORDS;
    if (i < CHROMA_WORDS * 2) { extend(i % CHROMA_WORDS, select(REF_U, REF_V, i >= CHROMA_WORDS), CHROMA, ROWS * 8, u32(PAD) / 2); }
  }
}`,
  };

  // ---------------------------------------------------------------------------------------------
  // Entropy coding, clause 9.2. The same code first measures and then writes.
  const nibbles = (places: number[]) => places.reduceRight((word, place) => word * 16 + place, 0);
  const coder = `
fn put_ue(value: u32) {
  let bits = firstLeadingBit(value + 1);
  if (bits > 15) { put(bits, 0); put(bits + 1, value + 1); } // Longer than a word
  else { put(bits * 2 + 1, value + 1); }
}
fn put_se(value: i32) { put_ue(select(u32(-value) * 2, u32(value) * 2 - 1, value > 0)); }
fn put_code(entry: u32) { put(entry & 31, entry >> 5); }

/// The coefficients from first on of the block at base. context is nC, or -1 for the DC of chroma.
/// Only blocks that are not empty were stored. (There are no arrays here, as they would be slow.)
var<private> block_base: u32;
var<private> is_plain: bool;
fn level_at(i: u32) -> i32 {
  let zigzag = (select(${nibbles(ZIGZAG.slice(8))}u, ${nibbles(ZIGZAG.slice(0, 8))}u, i < 8) >> (i % 8 * 4)) & 15;
  let j = select(zigzag, i, is_plain);
  return i32(levels[block_base + j / 2] << (16 - j % 2 * 16)) >> 16;
}
fn put_block(base: u32, first: u32, size: u32, context: i32, is_empty: bool) {
  block_base = base;
  is_plain = context < 0;
  // Which coefficients there are, and which of them are 1 or -1
  var some = 0u;
  var small = 0u;
  for (var i = first; i < first + size && !is_empty; i++) {
    let level = level_at(i);
    some |= u32(level != 0) << (i - first);
    small |= u32(abs(level) == 1) << (i - first);
  }
  let total = countOneBits(some);
  var ones = 0u;
  for (var rest = some; ones < 3 && rest != 0; ones++) {
    let place = firstLeadingBit(rest);
    if (((small >> place) & 1) == 0) { break; }
    rest ^= 1u << place;
  }
  let table = select(select(select(select(204u, 136u, context < 8), 68u, context < 4), 0u, context < 2), ${TABLES.chromaToken}u, context < 0);
  put_code(tables[table + total * 4 + ones]);
  if (total == 0) { return; }

  var suffix = select(0u, 1u, total > 10 && ones < 3);
  var i = 0u;
  for (var rest = some; rest != 0; i++) {
    let place = firstLeadingBit(rest);
    rest ^= 1u << place;
    let level = level_at(first + place);
    if (i < ones) { put(1, u32(level < 0)); continue; }
    var code = select(-2 * level - 1, 2 * level - 2, level > 0);
    if (i == ones && ones < 3) { code -= 2; }
    let c = u32(code);
    if (suffix == 0 && c < 14) { put(c + 1, 1); }
    else if (suffix == 0 && c < 30) { put(19, 16 | (c - 14)); }
    else if (suffix > 0 && c < (15u << suffix)) { put((c >> suffix) + 1 + suffix, (1u << suffix) | (c & ((1u << suffix) - 1))); }
    else { put(28, 4096 | (c - (15u << max(suffix, 1)))); }
    suffix = max(suffix, 1);
    if (abs(level) > (3 << (suffix - 1)) && suffix < 6) { suffix++; }
  }

  var place = firstLeadingBit(some);
  var zeros = place + 1 - total;
  if (total < size) {
    if (context < 0) { put_code(tables[${TABLES.chromaZeros}u + total * 4 + zeros]); }
    else { put_code(tables[${TABLES.zeros}u + total * 16 + zeros]); }
  }
  var rest = some ^ (1u << place);
  while (rest != 0 && zeros > 0) {
    let next = firstLeadingBit(rest);
    rest ^= 1u << next;
    let run = place - next - 1;
    put_code(tables[${TABLES.runs}u + min(zeros, 7) * 16 + run]);
    zeros -= run;
    place = next;
  }
}

fn count_at(mb: u32, plane: u32, p: vec2u) -> i32 {
  let word = select(COUNTS + p.y, COUNTS + 3 + plane, plane > 0);
  return i32((blocks[mb * BLOCK + word] >> ((p.x + select(0u, p.y * 2, plane > 0)) * 8)) & 255);
}
/// Clause 9.2.1: the number of coefficients to expect, from the blocks to the left and above.
fn context_of(mb: u32, plane: u32, p: vec2u) -> i32 {
  let last = select(3u, 1u, plane > 0);
  var sum = 0;
  var both = 0;
  if (p.x > 0) { sum += count_at(mb, plane, vec2u(p.x - 1, p.y)); both++; }
  else if (mb % COLUMNS > 0) { sum += count_at(mb - 1, plane, vec2u(last, p.y)); both++; }
  if (p.y > 0) { sum += count_at(mb, plane, vec2u(p.x, p.y - 1)); both++; }
  else if (mb >= COLUMNS) { sum += count_at(mb - COLUMNS, plane, vec2u(p.x, last)); both++; }
  return select(sum, (sum + 1) >> 1, both == 2);
}

fn put_header(mb: u32, flags: u32) {
  let at = mb * BLOCK;
  let pattern = tables[${TABLES.patterns}u + (flags & 63)];
  if (frame.is_key == 0) { put_ue(blocks[at + RUN]); }
  if ((flags & INTRA) != 0) {
    let first = select(5u, 0u, frame.is_key == 1);
    if ((flags & INTRA_16) != 0) {
      put_ue(first + 1 + ((flags >> 8) & 3) + ((flags >> 4) & 3) * 4 + select(0u, 12u, (flags & 15) != 0));
      put_ue((flags >> 10) & 3);
      put(1, 1); // The quantizer does not change.
      return;
    }
    put_ue(first);
    for (var i = 0u; i < 16; i++) {
      let code = (blocks[at + CODES + i / 8] >> (i % 8 * 4)) & 15;
      if (code == 15) { put(1, 1); } else { put(4, code); }
    }
    put_ue((flags >> 10) & 3);
    put_ue(pattern & 255);
  } else {
    put_ue(0); // One vector for the whole macroblock
    let difference = unpack_vector(blocks[at + CODES]);
    put_se(difference.x);
    put_se(difference.y);
    put_ue(pattern >> 8);
  }
  if ((flags & 63) != 0) { put(1, 1); }
}

/// The header (0), the luma DC (1), 16 luma blocks, two chroma DCs and 8 chroma blocks.
fn put_unit(mb: u32, unit: u32) {
  let flags = blocks[mb * BLOCK];
  if ((flags & SKIP) != 0) { return; }
  let base = mb * LEVELS;
  let is_16 = (flags & INTRA_16) != 0;
  if (unit == 0) { put_header(mb, flags); }
  else if (unit == 1) { if (is_16) { put_block(base + LUMA_DC, 0, 16, context_of(mb, 0, vec2u(0)), false); } }
  else if (unit < 18) {
    let i = unit - 2;
    if (((flags >> (i / 4)) & 1) != 0) { put_block(base + i * 8, u32(is_16), select(16u, 15u, is_16), context_of(mb, 0, block_at(i)), count_at(mb, 0, block_at(i)) == 0); }
  } else if (unit < 20) {
    if ((flags & 48) != 0) { put_block(base + CHROMA_DC + (unit - 18) * 2, 0, 4, -1, false); }
  } else if ((flags & 32) != 0) {
    let i = unit - 20;
    let p = vec2u(i % 2, i / 2 % 2);
    put_block(base + (16 + i) * 8, 1, 15, context_of(mb, 1 + i / 4, p), count_at(mb, 1 + i / 4, p) == 0);
  }
}
`;

  passes.measure = {
    bindings: ["frame", "tables", "blocks=", "levels="],
    groups: [Math.ceil(count / 2)],
    code: `${common}
var<private> length: u32;
fn put(bits: u32, value: u32) { length += bits; }
${coder}
var<workgroup> lengths: array<u32, 64>;
// Two macroblocks at a time, as 28 units are few for a workgroup.
@compute @workgroup_size(64) fn main(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) id: u32) {
  let mb = group.x * 2 + id / 32;
  let unit = id % 32;
  if (mb < COUNT && unit < 28) { put_unit(mb, unit); }
  lengths[id] = length;
  workgroupBarrier();
  if (mb >= COUNT || unit >= 28) { return; }
  // Where the next unit starts, and for the last one the length of the macroblock
  var sum = 0u;
  for (var i = id - unit; i <= id; i++) { sum += lengths[i]; }
  levels[mb * LEVELS + NOTES + unit] = sum;
  if (unit == 27) { blocks[mb * BLOCK + START] = sum; }
}`,
  };

  passes.write = {
    bindings: ["frame", "tables", "blocks", "levels", "bits~"],
    groups: [Math.ceil(count / 2)],
    code: `${common}
var<private> position: u32;
var<private> word: u32;
fn flush(value: u32) {
  let swapped = (value >> 24) | ((value >> 8) & 0xff00) | ((value << 8) & 0xff0000) | (value << 24);
  if (value != 0) { atomicOr(&bits[position / 32], swapped); }
}
fn put(size: u32, value: u32) {
  let used = position % 32;
  word |= (value << (32 - size)) >> used;
  if (used + size >= 32) {
    flush(word);
    word = 0;
    if (used + size > 32) { word = value << (64 - used - size); }
  }
  position += size;
}
${coder}
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
  let mb = id.x / 32;
  let unit = id.x % 32;
  if (mb >= COUNT || unit >= 28) { return; }
  let at = mb * LEVELS + NOTES;
  let start = blocks[mb * BLOCK + START];
  position = start;
  if (unit > 0) { position += levels[at + unit - 1]; }
  if (start + levels[at + 27] > ${buffers.bits * 8}u) { return; }
  put_unit(mb, unit);
  if (word != 0) { flush(word); }
}`,
  };

  /**
   * A running total over all macroblocks, in one workgroup: each invocation goes through its share
   * twice, four at a time, as most of the time is spent waiting for memory. `value` is that of the
   * macroblock `mb`, and `store` what to do with `total`, which is that of all before.
   */
  const scan = (bindings: string[], value: string, combine: (a: string, b: string) => string, store: string, finish: string): Pass => ({
    bindings,
    groups: [1],
    code: `${common}
const SHARE = ${Math.ceil(count / 1024) * 4}u;
var<workgroup> totals: array<u32, 256>;
var<workgroup> before: array<u32, 16>;
fn load(i: u32) -> u32 { let mb = min(i, COUNT - 1); let value = ${value}; return select(0u, value, i < COUNT); }
fn load_4(i: u32) -> vec4u { return vec4u(load(i), load(i + 1), load(i + 2), load(i + 3)); }
fn combine(a: u32, b: u32) -> u32 { return ${combine("a", "b")}; }

@compute @workgroup_size(256) fn main(@builtin(local_invocation_index) id: u32) {
  let first = id * SHARE;
  var total = 0u;
  for (var i = first; i < first + SHARE; i += 4) {
    let values = load_4(i);
    total = combine(total, combine(combine(values.x, values.y), combine(values.z, values.w)));
  }
  totals[id] = total;
  workgroupBarrier();
  // Running totals within each 16 of those, and then of the sixteens
  if (id < 16) {
    total = 0;
    for (var i = id * 16; i < id * 16 + 16; i++) { total = combine(total, totals[i]); totals[i] = total; }
  }
  workgroupBarrier();
  if (id == 0) {
    total = 0;
    for (var i = 0u; i < 16; i++) { before[i] = total; total = combine(total, totals[i * 16 + 15]); }
  }
  workgroupBarrier();
  total = before[id / 16];
  if (id % 16 > 0) { total = combine(total, totals[id - 1]); }
  for (var i = first; i < first + SHARE; i += 4) {
    let values = load_4(i);
    for (var j = 0u; j < 4; j++) {
      let mb = i + j;
      if (mb < COUNT) { ${store} }
      total = combine(total, values[j]);
    }
  }
  if (id == 255) { ${finish} }
}`,
  });

  // The number of the last macroblock that is not skipped, plus one.
  passes.runs = scan(
    ["blocks=", "bits="], "select(mb + 1, 0u, (blocks[mb * BLOCK] & SKIP) != 0)", (a, b) => `max(${a}, ${b})`,
    "blocks[mb * BLOCK + RUN] = mb - total;", "bits[1] = COUNT - total;",
  );
  // `measure` has left the length of each where its start will be.
  passes.starts = scan(
    ["frame", "blocks=", "bits="], "blocks[mb * BLOCK + START]", (a, b) => `${a} + ${b}`,
    "blocks[mb * BLOCK + START] = frame.start + total;", "bits[0] = total;",
  );

  return passes;
};

/** Declares the buffers of a pass: "name" is read only, "name=" also written, and "name~" atomic. */
export const createBindings = (names: string[]): { code: string; entries: GPUBindGroupLayoutEntry[]; buffers: string[] } => {
  const entries: GPUBindGroupLayoutEntry[] = [];
  const buffers: string[] = [];
  const code = names.map((name, binding) => {
    const at = `@group(0) @binding(${binding})`;
    const access = name.slice(-1);
    const isWritten = access === "=" || access === "~";
    const buffer = isWritten ? name.slice(0, -1) : name;
    buffers.push(buffer);
    const visibility = 4; // GPUShaderStage.COMPUTE
    if (name === "texture") {
      entries.push({ binding, visibility, texture: {} });
      return `${at} var image: texture_2d<f32>;`;
    }
    if (name === "frame" || name === "wave") {
      entries.push({ binding, visibility, buffer: { type: "uniform", hasDynamicOffset: name === "wave" } });
      return `${at} var<uniform> ${name}: ${name === "frame" ? "Frame" : "vec4u"};`;
    }
    entries.push({ binding, visibility, buffer: { type: isWritten ? "storage" : "read-only-storage" } });
    return `${at} var<storage, ${isWritten ? "read_write" : "read"}> ${buffer}: array<${access === "~" ? "atomic<u32>" : "u32"}>;`;
  }).join("\n");
  return { code, entries, buffers };
};
