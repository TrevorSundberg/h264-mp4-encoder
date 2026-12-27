// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// The integer arithmetic of native/hme_color.c, for all shaders: the rows for Y, U and V.
import type { ColorSpace } from "./types.js";

export const MATRICES: Record<ColorSpace, string[]> = {
  bt601: ["8414, 16520, 3208", "-4857, -9535, 14392", "14392, -12052, -2340"],
  bt709: ["5983, 20127, 2032", "-3298, -11094, 14392", "14392, -13072, -1320"],
};
