// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// RGB with or without alpha, in both orders, to limited-range YUV 4:2:0. Chroma is the average of
// each 2x2 block, where the last column or row of an odd size counts twice. The scalar and SIMD paths
// use the same integer arithmetic, so their output is identical.
#include "hme.h"

#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

// Q15 coefficients. Luma rows sum to 219/255 and chroma rows sum to 0, so white maps to
// exactly 235 and every gray maps to neutral chroma.
typedef struct
{
  int16_t y[3], u[3], v[3];
} matrix_t;

static const matrix_t matrices[2] = {
    [HME_MATRIX_BT601] = {{8414, 16520, 3208}, {-4857, -9535, 14392}, {14392, -12052, -2340}},
    [HME_MATRIX_BT709] = {{5983, 20127, 2032}, {-3298, -11094, 14392}, {14392, -13072, -1320}},
};

#define Y_BIAS ((16 << 15) + (1 << 14))
#define UV_BIAS ((128 << 17) + (1 << 16)) // Two extra bits because chroma sums four pixels.

static inline uint8_t luma(const uint8_t *p, const int16_t c[3])
{
  return (uint8_t)((p[0] * c[0] + p[1] * c[1] + p[2] * c[2] + Y_BIAS) >> 15);
}

// right is how many bytes the second column is after the first.
static void convert_block(const uint8_t *top, const uint8_t *bottom, uint32_t right, const matrix_t *m,
                          uint8_t *y0, uint8_t *y1, uint8_t *u, uint8_t *v)
{
  const uint8_t *top_right = top + right, *bottom_right = bottom + right;
  y0[0] = luma(top, m->y);
  y0[1] = luma(top_right, m->y);
  y1[0] = luma(bottom, m->y);
  y1[1] = luma(bottom_right, m->y);
  const int a = top[0] + top_right[0] + bottom[0] + bottom_right[0];
  const int b = top[1] + top_right[1] + bottom[1] + bottom_right[1];
  const int c = top[2] + top_right[2] + bottom[2] + bottom_right[2];
  *u = (uint8_t)((a * m->u[0] + b * m->u[1] + c * m->u[2] + UV_BIAS) >> 17);
  *v = (uint8_t)((a * m->v[0] + b * m->v[1] + c * m->v[2] + UV_BIAS) >> 17);
}

#ifdef __wasm_simd128__
typedef struct
{
  v128_t even, odd; // Channels 0 and 2, then channel 1 (alpha is multiplied by zero).
} coefficients_t;

static inline coefficients_t splat(const int16_t c[3])
{
  return (coefficients_t){
      wasm_i16x8_make(c[0], c[2], c[0], c[2], c[0], c[2], c[0], c[2]),
      wasm_i16x8_make(c[1], 0, c[1], 0, c[1], 0, c[1], 0)};
}

static inline v128_t weigh(v128_t even, v128_t odd, const coefficients_t *c, v128_t bias)
{
  return wasm_i32x4_add(wasm_i32x4_add(wasm_i32x4_dot_i16x8(even, c->even), wasm_i32x4_dot_i16x8(odd, c->odd)), bias);
}

// Sums horizontally adjacent pixels: 8 pixels in, 4 out.
static inline v128_t pair_sum(v128_t a, v128_t b)
{
  return wasm_i16x8_add(wasm_i32x4_shuffle(a, b, 0, 2, 4, 6), wasm_i32x4_shuffle(a, b, 1, 3, 5, 7));
}

// Four of 16 pixels, each in 4 bytes, of which the last means nothing.
static inline v128_t load_4(const uint8_t *p, int i, uint32_t bytes)
{
  if (bytes == 4)
  {
    return wasm_v128_load(p + i * 16);
  }
  if (i == 3) // Ends with the last pixel and not after it, as that may be the end of the memory.
  {
    const v128_t last = wasm_v128_load(p + 32);
    return wasm_i8x16_shuffle(last, last, 4, 5, 6, 7, 7, 8, 9, 10, 10, 11, 12, 13, 13, 14, 15, 15);
  }
  const v128_t pixels = wasm_v128_load(p + i * 12);
  return wasm_i8x16_shuffle(pixels, pixels, 0, 1, 2, 3, 3, 4, 5, 6, 6, 7, 8, 9, 9, 10, 11, 12);
}

// Converts 16 pixels of one row to luma and splits their channels for chroma.
static inline v128_t luma_16(const uint8_t *p, uint32_t bytes, const coefficients_t *c, v128_t even[4], v128_t odd[4])
{
  const v128_t mask = wasm_i16x8_const_splat(0xFF);
  const v128_t bias = wasm_i32x4_const_splat(Y_BIAS);
  v128_t sum[4];
#pragma clang loop unroll(full)
  for (int i = 0; i < 4; ++i)
  {
    const v128_t pixels = load_4(p, i, bytes);
    even[i] = wasm_v128_and(pixels, mask);
    odd[i] = wasm_u16x8_shr(pixels, 8);
    sum[i] = wasm_i32x4_shr(weigh(even[i], odd[i], c, bias), 15);
  }
  return wasm_u8x16_narrow_i16x8(wasm_i16x8_narrow_i32x4(sum[0], sum[1]), wasm_i16x8_narrow_i32x4(sum[2], sum[3]));
}
#endif

// Inlined once for each number of bytes per pixel, so that the loops do not have to look at it.
static inline __attribute__((always_inline)) void convert_rows(const uint8_t *pixels, uint32_t bytes, uint32_t width, uint32_t height,
                                                               const matrix_t *m, const hme_planes *out)
{
  const size_t stride = (size_t)width * bytes;
#ifdef __wasm_simd128__
  const coefficients_t cy = splat(m->y), cu = splat(m->u), cv = splat(m->v);
  const v128_t uv_bias = wasm_i32x4_const_splat(UV_BIAS);
#endif

  for (uint32_t row = 0; row < height; row += 2)
  {
    const uint8_t *top = pixels + row * stride;
    const uint8_t *bottom = row + 1 < height ? top + stride : top;
    uint8_t *y0 = out->y + (size_t)row * out->y_stride;
    uint8_t *y1 = y0 + out->y_stride;
    uint8_t *u = out->u + (size_t)(row / 2) * out->uv_stride;
    uint8_t *v = out->v + (size_t)(row / 2) * out->uv_stride;
    uint32_t x = 0;
#ifdef __wasm_simd128__
    for (; x + 16 <= width; x += 16)
    {
      v128_t even0[4], odd0[4], even1[4], odd1[4];
      wasm_v128_store(y0 + x, luma_16(top + x * bytes, bytes, &cy, even0, odd0));
      wasm_v128_store(y1 + x, luma_16(bottom + x * bytes, bytes, &cy, even1, odd1));

      const v128_t even_a = pair_sum(wasm_i16x8_add(even0[0], even1[0]), wasm_i16x8_add(even0[1], even1[1]));
      const v128_t even_b = pair_sum(wasm_i16x8_add(even0[2], even1[2]), wasm_i16x8_add(even0[3], even1[3]));
      const v128_t odd_a = pair_sum(wasm_i16x8_add(odd0[0], odd1[0]), wasm_i16x8_add(odd0[1], odd1[1]));
      const v128_t odd_b = pair_sum(wasm_i16x8_add(odd0[2], odd1[2]), wasm_i16x8_add(odd0[3], odd1[3]));

      const v128_t u16 = wasm_i16x8_narrow_i32x4(wasm_i32x4_shr(weigh(even_a, odd_a, &cu, uv_bias), 17),
                                                 wasm_i32x4_shr(weigh(even_b, odd_b, &cu, uv_bias), 17));
      const v128_t v16 = wasm_i16x8_narrow_i32x4(wasm_i32x4_shr(weigh(even_a, odd_a, &cv, uv_bias), 17),
                                                 wasm_i32x4_shr(weigh(even_b, odd_b, &cv, uv_bias), 17));
      const v128_t uv = wasm_u8x16_narrow_i16x8(u16, v16);
      wasm_v128_store64_lane(u + x / 2, uv, 0);
      wasm_v128_store64_lane(v + x / 2, uv, 1);
    }
#endif
    for (; x < width; x += 2)
    {
      convert_block(top + x * bytes, bottom + x * bytes, x + 1 < width ? bytes : 0, m, y0 + x, y1 + x, u + x / 2, v + x / 2);
    }
  }
}

void hme_convert_rgb(const uint8_t *pixels, uint32_t width, uint32_t height, uint32_t format,
                     uint32_t matrix, const hme_planes *out)
{
  matrix_t m = matrices[matrix == HME_MATRIX_BT601 ? HME_MATRIX_BT601 : HME_MATRIX_BT709];
  if (format == HME_FORMAT_BGRA || format == HME_FORMAT_BGR)
  {
    int16_t *const rows[3] = {m.y, m.u, m.v};
    for (int i = 0; i < 3; ++i)
    {
      const int16_t swap = rows[i][0];
      rows[i][0] = rows[i][2];
      rows[i][2] = swap;
    }
  }
  if (hme_pixel_bytes(format) == 4)
  {
    convert_rows(pixels, 4, width, height, &m, out);
  }
  else
  {
    convert_rows(pixels, 3, width, height, &m, out);
  }
}

void hme_split_nv12(const uint8_t *uv, uint32_t width, uint32_t height, const hme_planes *out)
{
  const uint32_t columns = (width + 1) / 2;
  for (uint32_t row = 0; row < (height + 1) / 2; ++row)
  {
    const uint8_t *in = uv + (size_t)row * columns * 2;
    uint8_t *u = out->u + (size_t)row * out->uv_stride;
    uint8_t *v = out->v + (size_t)row * out->uv_stride;
    uint32_t x = 0;
#ifdef __wasm_simd128__
    for (; x + 16 <= columns; x += 16)
    {
      const v128_t a = wasm_v128_load(in + x * 2);
      const v128_t b = wasm_v128_load(in + x * 2 + 16);
      wasm_v128_store(u + x, wasm_i8x16_shuffle(a, b, 0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30));
      wasm_v128_store(v + x, wasm_i8x16_shuffle(a, b, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31));
    }
#endif
    for (; x < columns; ++x)
    {
      u[x] = in[x * 2];
      v[x] = in[x * 2 + 1];
    }
  }
}
