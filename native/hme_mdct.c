// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// The modified discrete cosine transform. 2N samples are folded into N, whose DCT-IV is a complex
// Fourier transform of half that size between two rotations.
//
// The Fourier transform is Stockham's, which needs no reordering at the end. Real and imaginary
// parts are apart, and the innermost loops run over neighbors, so that clang turns them into SIMD.
#include "hme_audio.h"

#include <math.h>
#include <stdlib.h>

typedef struct
{
  float re, im;
} complex_f;

struct hme_mdct
{
  uint32_t size;       // N
  uint32_t half;       // N / 2, the size of the Fourier transform
  complex_f *turns;    // exp(-2 pi i k / half)
  complex_f *rotation; // exp(-pi i (8k + 1) / 8N)
  float *work;         // Folded samples, then two pairs of real and imaginary parts.
};

double hme_sine(double turns)
{
  turns -= floor(turns + 0.5);
  if (turns > 0.25 || turns < -0.25)
    turns = (turns > 0 ? 0.5 : -0.5) - turns;
  const double x = turns * (2 * M_PI), square = x * x;
  double sum = 0;
  for (int n = 18; n > 0; n -= 2) // The Taylor series, from its last term
    sum = (1 - sum) * square / (n * (n + 1));
  return x * (1 - sum);
}

hme_mdct *hme_mdct_create(uint32_t size)
{
  hme_mdct *m = calloc(1, sizeof *m);
  if (!m)
    return NULL;
  m->size = size;
  m->half = size / 2;
  m->turns = malloc(m->half * sizeof *m->turns);
  m->rotation = malloc(m->half * sizeof *m->rotation);
  m->work = malloc(3 * size * sizeof *m->work);
  if (!m->turns || !m->rotation || !m->work)
  {
    hme_mdct_destroy(m);
    return NULL;
  }
  for (uint32_t k = 0; k < m->half; ++k)
  {
    const double turn = -(double)k / m->half;
    const double angle = -(8.0 * k + 1) / (16.0 * size);
    m->turns[k] = (complex_f){(float)hme_sine(turn + 0.25), (float)hme_sine(turn)};
    m->rotation[k] = (complex_f){(float)hme_sine(angle + 0.25), (float)hme_sine(angle)};
  }
  return m;
}

void hme_mdct_destroy(hme_mdct *m)
{
  if (!m)
    return;
  free(m->turns);
  free(m->rotation);
  free(m->work);
  free(m);
}

// One step of the transform: `count` groups that are `count * stride` apart are combined by `radix`.
#define INPUT(n) const float r##n = in_re[k + stride * n * count], i##n = in_im[k + stride * n * count]
#define OUTPUT(n, real, imaginary)                          \
  do                                                        \
  {                                                         \
    const float re_ = (real), im_ = (imaginary);            \
    out_re[k + stride * n] = re_ * w[n].re - im_ * w[n].im; \
    out_im[k + stride * n] = re_ * w[n].im + im_ * w[n].re; \
  } while (0)

static void step(const hme_mdct *m, uint32_t radix, uint32_t count, uint32_t stride,
                 const float *restrict in_re, const float *restrict in_im, float *restrict out_re, float *restrict out_im)
{
  for (uint32_t j = 0; j < count; ++j)
  {
    complex_f w[5];
    for (uint32_t i = 0; i < radix; ++i)
      w[i] = m->turns[i * j * stride];
    if (radix == 4)
    {
      for (uint32_t k = 0; k < stride; ++k)
      {
        INPUT(0);
        INPUT(1);
        INPUT(2);
        INPUT(3);
        const float ar = r0 + r2, ai = i0 + i2, br = r0 - r2, bi = i0 - i2;
        const float cr = r1 + r3, ci = i1 + i3, dr = i1 - i3, di = r3 - r1;
        out_re[k] = ar + cr;
        out_im[k] = ai + ci;
        OUTPUT(1, br + dr, bi + di);
        OUTPUT(2, ar - cr, ai - ci);
        OUTPUT(3, br - dr, bi - di);
      }
    }
    else if (radix == 2)
    {
      for (uint32_t k = 0; k < stride; ++k)
      {
        INPUT(0);
        INPUT(1);
        out_re[k] = r0 + r1;
        out_im[k] = i0 + i1;
        OUTPUT(1, r0 - r1, i0 - i1);
      }
    }
    else if (radix == 3)
    {
      const float s = 0.86602540378443864676f;
      for (uint32_t k = 0; k < stride; ++k)
      {
        INPUT(0);
        INPUT(1);
        INPUT(2);
        const float ar = r1 + r2, ai = i1 + i2, br = s * (i1 - i2), bi = s * (r2 - r1);
        const float cr = r0 - 0.5f * ar, ci = i0 - 0.5f * ai;
        out_re[k] = r0 + ar;
        out_im[k] = i0 + ai;
        OUTPUT(1, cr + br, ci + bi);
        OUTPUT(2, cr - br, ci - bi);
      }
    }
    else
    {
      const float c1 = 0.30901699437494742410f, c2 = -0.80901699437494742410f;
      const float s1 = 0.95105651629515357212f, s2 = 0.58778525229247312917f;
      for (uint32_t k = 0; k < stride; ++k)
      {
        INPUT(0);
        INPUT(1);
        INPUT(2);
        INPUT(3);
        INPUT(4);
        const float ar = r1 + r4, ai = i1 + i4, br = r2 + r3, bi = i2 + i3;
        const float cr = r1 - r4, ci = i1 - i4, dr = r2 - r3, di = i2 - i3;
        const float er = r0 + c1 * ar + c2 * br, ei = i0 + c1 * ai + c2 * bi;
        const float fr = r0 + c2 * ar + c1 * br, fi = i0 + c2 * ai + c1 * bi;
        const float gr = s1 * ci + s2 * di, gi = -s1 * cr - s2 * dr;
        const float hr = s2 * ci - s1 * di, hi = -s2 * cr + s1 * dr;
        out_re[k] = r0 + ar + br;
        out_im[k] = i0 + ai + bi;
        OUTPUT(1, er + gr, ei + gi);
        OUTPUT(2, fr + hr, fi + hi);
        OUTPUT(3, fr - hr, fi - hi);
        OUTPUT(4, er - gr, ei - gi);
      }
    }
    in_re += stride;
    in_im += stride;
    out_re += stride * radix;
    out_im += stride * radix;
  }
}

void hme_mdct_forward(hme_mdct *m, const float *samples, float *coefficients)
{
  const uint32_t n = m->size, half = m->half;
  float *folded = m->work;
  float *re = m->work + n, *im = re + half, *next_re = im + half, *next_im = next_re + half;

  // The four quarters a, b, c, d of the input become -c' - d and a - b', where ' reverses.
  for (uint32_t i = 0; i < half; ++i)
  {
    folded[i] = -samples[n + half - 1 - i] - samples[n + half + i];
    folded[half + i] = samples[i] - samples[n - 1 - i];
  }
  for (uint32_t i = 0; i < half; ++i)
  {
    const float a = folded[2 * i], b = folded[n - 1 - 2 * i];
    const complex_f w = m->rotation[i];
    re[i] = a * w.re - b * w.im;
    im[i] = a * w.im + b * w.re;
  }
  // Factors of 4 first, as they are the cheapest.
  for (uint32_t left = half, stride = 1; left > 1;)
  {
    const uint32_t radix = left % 4 == 0 ? 4 : left % 2 == 0 ? 2 : left % 3 == 0 ? 3 : 5;
    left /= radix;
    step(m, radix, left, stride, re, im, next_re, next_im);
    stride *= radix;
    float *const swap_re = re, *const swap_im = im;
    re = next_re;
    im = next_im;
    next_re = swap_re;
    next_im = swap_im;
  }
  for (uint32_t i = 0; i < half; ++i)
  {
    const complex_f w = m->rotation[i];
    coefficients[2 * i] = re[i] * w.re - im[i] * w.im;
    coefficients[n - 1 - 2 * i] = -(re[i] * w.im + im[i] * w.re);
  }
}
