// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// The order in which the shader `deblock` filters the edges in and around a macroblock.

/** 0 for a vertical and 1 for a horizontal edge, its place, the first line, and the number of lines. */
const LUMA_STEPS = [
  [0, -4, -8, 8], [1, -4, -8, 8], // Above to the left
  [0, 0, -8, 8], [0, 4, -8, 8], [0, 8, -8, 8], [0, 12, -8, 8], [1, -4, 0, 16], // Above
  [0, 16, -8, 8], // Above to the right
  [0, -4, 0, 16], [1, 0, -8, 8], [1, 4, -8, 8], [1, 8, -8, 8], [1, 12, -8, 8], // To the left
  [0, 0, 0, 16], [0, 4, 0, 16], [0, 8, 0, 16], [0, 12, 0, 16], [1, 0, 0, 16], [1, 4, 0, 16], [1, 8, 0, 16], [1, 12, 0, 16],
  [0, 16, 0, 16], // To the right
  [0, -4, 16, 8], [1, 16, -8, 8], [1, 20, -8, 8], // Below to the left
  [0, 0, 16, 8], [0, 4, 16, 8], [0, 8, 16, 8], [0, 12, 16, 8], [1, 16, 0, 16], // Below
];
/** Filters of chroma change only the two pixels at the edge, so that less of the window matters. */
const CHROMA_STEPS = [
  [0, 0, -2, 2], [0, 4, -2, 2], [0, 8, -2, 2],
  [1, 0, -2, 2], [1, 4, -2, 2],
  [0, 0, 0, 8], [0, 4, 0, 8], [1, 0, 0, 8], [1, 4, 0, 8], [0, 8, 0, 8],
  [1, 8, -2, 2], [0, 0, 8, 2], [0, 4, 8, 2], [1, 8, 0, 8],
];

/**
 * Splits the steps of the deblocking filter into parts of four lines, and puts those that do not
 * touch the same pixels into rounds of 16, with every part after the ones that it depends on.
 * A part is a word: the first pixel after the edge in its first line (11 bits), whether the edge is
 * horizontal, chroma, and whether chroma has four lines here and not two, then the edge of a block
 * that it belongs to (7 bits, see `EDGES`). Rounds are filled up with zeros.
 */
const plan = (luma: number[][], chroma: number[][]): number[] => {
  interface Part { word: number; before: Part[]; depth: number; round: number }
  const parts: Part[] = [];
  const split = (steps: number[][], stride: number, base: number, corner: number[], unit: number, reach: number) => {
    const placed: { part: Part; reads: Set<number>; writes: Set<number> }[] = [];
    for (const [direction, edge, first, count] of steps) {
      for (let line = first; line < first + count; line += 4) {
        const isOuter = edge % (unit * 4) === 0;
        const lines = Math.min(4, first + count - line);
        const at = (across: number, along: number) => {
          const [x, y] = direction ? [along, across] : [across, along];
          return base + (y - corner[1]) * stride + x - corner[0];
        };
        const reads = new Set<number>();
        const writes = new Set<number>();
        for (let i = 0; i < lines; ++i) {
          for (let k = -(reach + +isOuter); k < reach + +isOuter; ++k) reads.add(at(edge + k, line + i));
          for (let k = 1 - (reach + +isOuter); k < reach + +isOuter - 1; ++k) writes.add(at(edge + k, line + i));
        }
        const [x, y] = direction ? [line, edge] : [edge, line];
        const block = direction * 56 + (Math.floor(y / unit) + 2) * 7 + Math.floor(x / unit) + 2;
        const word = at(edge, line) + direction * 2048 + (base ? 4096 : 0) + (base && lines === 4 ? 8192 : 0) + block * 2 ** 14;
        const touches = (a: Set<number>, b: Set<number>) => [...a].some(value => b.has(value));
        const before = placed.filter(other => touches(other.writes, reads) || touches(other.reads, writes)).map(other => other.part);
        const part = { word, before, depth: 0, round: -1 };
        placed.push({ part, reads, writes });
        parts.push(part);
      }
    }
  };
  split(luma, 28, 0, [-8, -8], 4, 3);
  split(chroma, 16, 896, [-4, -2], 2, 2);
  split(chroma, 16, 1088, [-4, -2], 2, 2);
  // Those that most others wait for go first.
  for (const part of [...parts].reverse()) part.before.forEach(other => { other.depth = Math.max(other.depth, part.depth + 1); });
  const rounds: number[] = [];
  for (let round = 0; parts.some(part => part.round < 0); ++round) {
    const ready = parts.filter(part => part.round < 0 && part.before.every(other => other.round >= 0 && other.round < round));
    const chosen = ready.sort((a, b) => b.depth - a.depth).slice(0, 16);
    chosen.forEach(part => { part.round = round; });
    rounds.push(...Array.from({ length: 16 }, (_, i) => chosen[i]?.word ?? 0));
  }
  return rounds;
};

const isOuter = (unit: number) => ([, edge]: number[]) => edge % (unit * 4) === 0;
const ALL = plan(LUMA_STEPS, CHROMA_STEPS);
/** For macroblocks where only the edges between macroblocks need a filter, which are most of them. */
const OUTER = plan(LUMA_STEPS.filter(isOuter(4)), CHROMA_STEPS.filter(isOuter(2)));

/** Vertical edges before each of 7x8 blocks, then the horizontal ones: the rounds of `ALL`, and from bit 16 on those of `OUTER`. */
const EDGES = Array.from({ length: 112 }, (_, edge) => {
  const rounds = (parts: number[]) => parts.reduce((mask, word, i) => {
    const first = word >> 14;
    const isHere = word && (first === edge || (word & 8192 && first + (word & 2048 ? 1 : 7) === edge));
    return isHere ? mask | (1 << (i >> 4)) : mask;
  }, 0);
  return rounds(ALL) | (rounds(OUTER) << 16);
});

export const DEBLOCKING = [...EDGES, ...ALL, ...OUTER];
export const ROUNDS = ALL.length / 16;
