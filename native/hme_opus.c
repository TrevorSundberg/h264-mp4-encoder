// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// An Opus encoder for music and any other sound: the CELT layer of RFC 6716 (with RFC 8251) at 48 kHz, in
// packets of 20 ms with a variable size. More than two channels are several streams in a packet (RFC 7845).
//
// A frame is transformed as one long block, or as eight short ones where a sound starts, and divided into
// 21 bands. For each band the level is coded, and the shape: the direction of the vector of its coefficients,
// as a number of pulses at places in the band. How many pulses there are follows from rules that the decoder
// repeats, from a tilt and from boosts of single bands. So most of this file has to do exactly what the format
// says. What is left to choose is chosen like this: a model of what the ear cannot hear says how many bits each
// band needs. That sets the size of the packet, and tilt and boosts bring the rules near to it.
#include "hme_audio.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

// Every user downloads this, and it is fast enough without unrolled loops and copies of functions.
#pragma clang attribute push(__attribute__((minsize)), apply_to = function)

enum
{
  FRAME = HME_OPUS_FRAME,
  LEVELS = 3,
  BLOCKS = 1 << LEVELS,      // Short blocks in a frame.
  SHORT = FRAME / BLOCKS,
  OVERLAP = 120,             // Of a block with the next, which is also the delay.
  BANDS = 21,
  MAX_WIDTH = 22 * BLOCKS,   // Coefficients of the widest band.
  CODED = 100 * BLOCKS,      // Coefficients below 20 kHz, which is all that the format codes.
  BIT = 8,                   // Bits are often counted in eighths.
  MAX_FINE = 8,              // Bits that refine a level.
  MAX_FRAME_BYTES = 1275,
  MIN_PERIOD = 15,
  MAX_PERIOD = 1022,
  HISTORY = 1032,            // Samples that the pitch filter looks back.
  QUALITIES = 11,
  SMEARING = 10,             // The usual one of the four values that the format has.
  PULSE_STEPS = 40,          // The numbers of pulses that the format knows for a vector.
  COMBINATION_ROWS = 15,
  COMBINATION_COLUMNS = 178,
};

// ---------------------------------------------------------------------------------------
// What this encoder chooses, by measurements with 15 different sounds.
// ---------------------------------------------------------------------------------------

// How much the size of packets follows what the ear needs: 0 is not at all.
static const float VARIATION = 0.5f;
// How much the needs of the ear change the usual shares of the bands.
static const float ADAPTION = 0.25f;
// The noise that a band masks is so many dB below it, for the lowest and the highest band.
static const float MASKING_LOW = 18, MASKING_HIGH = 6;
// How much louder noise would be than where the signal is even, from which on short blocks are used.
static const float ATTACK = 5;
// Tones mask so many dB less noise than noise does.
static const float TONALITY = 16;
// The least correlation at which the pitch filter is used, and how much of the best strength it gets.
static const float PITCH_LEAST = 0.4f, PITCH_PART = 0.5f;

// ---------------------------------------------------------------------------------------
// Numbers that the format prescribes. They are from RFC 6716 and the reference code in it, whose license
// is in THIRD_PARTY_LICENSES.md.
// ---------------------------------------------------------------------------------------

// Where the bands start, in units of 200 Hz.
static const uint8_t EDGES[BANDS + 1] = {
    0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 12, 14, 16, 20, 24, 28, 34, 40, 48, 60, 78, 100,
};

// Bits for each band at eleven qualities, in 1/32 bit per coefficient.
static const uint8_t ALLOCATION[QUALITIES][BANDS] = {
    {0},
    {90, 80, 75, 69, 63, 56, 49, 40, 34, 29, 20, 18, 10},
    {110, 100, 90, 84, 78, 71, 65, 58, 51, 45, 39, 32, 26, 20, 12},
    {118, 110, 103, 93, 86, 80, 75, 70, 65, 59, 53, 47, 40, 31, 23, 15, 4},
    {126, 119, 112, 104, 95, 89, 83, 78, 72, 66, 60, 54, 47, 39, 32, 25, 17, 12, 1},
    {134, 127, 120, 114, 103, 97, 91, 85, 78, 72, 66, 60, 54, 47, 41, 35, 29, 23, 16, 10, 1},
    {144, 137, 130, 124, 113, 107, 101, 95, 88, 82, 76, 70, 64, 57, 51, 45, 39, 33, 26, 15, 1},
    {152, 145, 138, 132, 123, 117, 111, 105, 98, 92, 86, 80, 74, 67, 61, 55, 49, 43, 36, 20, 1},
    {162, 155, 148, 142, 133, 127, 121, 115, 108, 102, 96, 90, 84, 77, 71, 65, 59, 53, 46, 30, 1},
    {172, 165, 158, 152, 143, 137, 131, 125, 118, 112, 106, 100, 94, 87, 81, 75, 69, 63, 56, 45, 20},
    {200, 200, 200, 200, 200, 200, 200, 200, 198, 193, 188, 183, 178, 173, 168, 163, 158, 153, 148, 129, 104},
};

// The most that a band can use, for mono and stereo, in 1/32 bit per coefficient less 64.
static const uint8_t CAPS[2][BANDS] = {
    {193, 193, 193, 193, 193, 193, 193, 193, 193, 193, 193, 193, 194, 194, 194, 184, 184, 173, 139, 65, 39},
    {204, 204, 204, 204, 204, 204, 204, 204, 201, 201, 201, 201, 198, 198, 198, 187, 187, 175, 140, 66, 40},
};

// The usual level of each band, in 1/16 of a factor of two.
static const uint8_t MEANS[BANDS] = {
    103, 100, 92, 85, 81, 77, 72, 70, 78, 75, 73, 71, 78, 74, 69, 72, 70, 74, 76, 71, 60,
};

// Coarse levels: the probability of 0 in 1/256 and how fast the others fall, with and without the last frame.
static const uint8_t LAPLACE[2][BANDS][2] = {
    {{42, 121}, {96, 66}, {108, 43}, {111, 40}, {117, 44}, {123, 32}, {120, 36}, {119, 33}, {127, 33}, {134, 34},
     {139, 21}, {147, 23}, {152, 20}, {158, 25}, {154, 26}, {166, 21}, {173, 16}, {184, 13}, {184, 10},
     {150, 13}, {139, 15}},
    {{22, 178}, {63, 114}, {74, 82}, {84, 83}, {92, 82}, {103, 62}, {96, 72}, {96, 67}, {101, 73}, {107, 72}, {113, 55},
     {118, 52}, {125, 52}, {118, 52}, {117, 55}, {135, 49}, {137, 39}, {157, 32}, {145, 29}, {97, 33}, {77, 40}},
};

// The changes of resolution that a band can choose from, by [short blocks][tf_select][tf_change].
static const int8_t RESOLUTIONS[2][2][2] = {{{0, -2}, {0, -3}}, {{3, 0}, {1, -1}}};

// The taps of the pitch filter: at the period, and one and two samples beside it.
static const float TAPS[3] = {0.3066406250f, 0.2170410156f, 0.1296386719f};

// Cumulative probabilities of the tilt.
static const uint8_t TRIMS[12] = {0, 2, 4, 9, 19, 41, 87, 109, 119, 124, 126, 128};

// ---------------------------------------------------------------------------------------
// Small helpers.
// ---------------------------------------------------------------------------------------

static int32_t min_i(int32_t a, int32_t b) { return a < b ? a : b; }
static int32_t max_i(int32_t a, int32_t b) { return a > b ? a : b; }
static int32_t clamp_i(int32_t v, int32_t low, int32_t high) { return min_i(max_i(v, low), high); }
static float min_f(float a, float b) { return a < b ? a : b; }
static float max_f(float a, float b) { return a > b ? a : b; }
static float clamp_f(float v, float low, float high) { return min_f(max_f(v, low), high); }
// Out of line, as they are used in many places that need not be fast.
#define SMALL __attribute__((noinline))
// For what runs a few times in a frame: the compiler prefers less code to more speed.
#define RARE __attribute__((noinline, cold))

static uint32_t bit_length(uint32_t v) { return v ? 32 - (uint32_t)__builtin_clz(v) : 0; }
static uint32_t width_of(uint32_t band) { return (uint32_t)(EDGES[band + 1] - EDGES[band]) * BLOCKS; }

// 8 log2(v), rounded up in the way of the format: from 16 bits of v, which are rounded up as well.
static SMALL uint32_t log2_eighths(uint32_t v)
{
  uint32_t log = bit_length(v) - 1;
  uint32_t m = log > 15 ? ((v - 1) >> (log - 15)) + 1 : v << (15 - log);
  for (int i = 0; i < 3; ++i)
  {
    m = (uint32_t)(((uint64_t)m * m + 0x7FFF) >> 15);
    log *= 2;
    if (m >= 0x10000)
    {
      m = (m + 1) >> 1;
      ++log;
    }
  }
  return log + (m > 0x8000);
}

// Four floats at a time. Without SIMD the compiler takes this apart, so both builds calculate the same.
typedef float f32x4 __attribute__((vector_size(16)));
typedef float f32x4_any __attribute__((vector_size(16), aligned(4)));
typedef int32_t i32x4 __attribute__((vector_size(16)));

static f32x4 load(const float *p) { return *(const f32x4_any *)p; }
static float sum4(f32x4 v) { return (v[0] + v[2]) + (v[1] + v[3]); }

static SMALL float dot(const float *a, const float *b, uint32_t n)
{
  f32x4 sums = {0};
  uint32_t i = 0;
  for (; i + 4 <= n; i += 4)
  {
    sums += load(a + i) * load(b + i);
  }
  float sum = sum4(sums);
  for (; i < n; ++i)
  {
    sum += a[i] * b[i];
  }
  return sum;
}

// ---------------------------------------------------------------------------------------
// The range coder. Symbols fill a packet from its start, and plain bits from its end.
// ---------------------------------------------------------------------------------------
typedef struct
{
  uint32_t low, range;
  uint32_t used;   // Whole bits so far, with a few that the last symbol has not settled yet.
  int32_t held;    // The last byte, which can still get a carry, or -1.
  uint32_t full;   // Bytes of 255 after it, through which a carry would pass.
  uint32_t head_size, tail_size;
  uint32_t tail, tail_bits;
  uint8_t *head_bytes, *tail_bytes;
} coder_t;

static void coder_start(coder_t *c, uint8_t *head, uint8_t *tail)
{
  *c = (coder_t){.range = 1u << 31, .used = 33, .held = -1, .head_bytes = head, .tail_bytes = tail};
}

// Bits that a decoder will have read so far, rounded up, and the same in eighths.
static uint32_t coder_bits(const coder_t *c) { return c->used - bit_length(c->range); }

static SMALL uint32_t coder_eighths(const coder_t *c)
{
  uint32_t log = bit_length(c->range);
  uint32_t m = c->range >> (log - 16);
  for (int i = 0; i < 3; ++i)
  {
    m = m * m >> 15;
    log = log * 2 + (m >> 16);
    m >>= m >> 16;
  }
  return c->used * 8 - log;
}

// Takes nine bits: a carry for the bytes before, and the next byte.
static SMALL void coder_shift(coder_t *c, uint32_t bits)
{
  if (bits == 255)
  {
    ++c->full;
    return;
  }
  const uint32_t carry = bits >> 8;
  if (c->held >= 0)
  {
    c->head_bytes[c->head_size++] = (uint8_t)((uint32_t)c->held + carry);
  }
  for (; c->full; --c->full)
  {
    c->head_bytes[c->head_size++] = (uint8_t)(255 + carry);
  }
  c->held = bits & 255;
}

static SMALL void coder_settle(coder_t *c)
{
  while (c->range <= 1u << 23)
  {
    coder_shift(c, c->low >> 23);
    c->low = c->low << 8 & 0x7FFFFFFF;
    c->range <<= 8;
    c->used += 8;
  }
}

// A symbol that has the part from `from` to `to` of the probabilities, which sum to `total`.
static SMALL void put_symbol(coder_t *c, uint32_t from, uint32_t to, uint32_t total)
{
  const uint32_t unit = c->range / total;
  if (from)
  {
    c->low += c->range - unit * (total - from);
    c->range = unit * (to - from);
  }
  else
  {
    c->range -= unit * (total - to);
  }
  coder_settle(c);
}

// A flag that is set with a probability of 1 / 2^rarity.
static SMALL void put_flag(coder_t *c, uint32_t flag, uint32_t rarity)
{
  const uint32_t part = c->range >> rarity;
  c->range -= part;
  if (flag)
  {
    c->low += c->range;
    c->range = part;
  }
  coder_settle(c);
}

static SMALL void put_bits(coder_t *c, uint32_t value, uint32_t count)
{
  c->tail |= value << c->tail_bits;
  c->tail_bits += count;
  c->used += count;
  for (; c->tail_bits >= 8; c->tail_bits -= 8)
  {
    c->tail_bytes[c->tail_size++] = (uint8_t)c->tail;
    c->tail >>= 8;
  }
}

// One of `total` values that are equally likely.
static SMALL void put_uniform(coder_t *c, uint32_t value, uint32_t total)
{
  const uint32_t length = bit_length(total - 1);
  if (length <= 8)
  {
    put_symbol(c, value, value + 1, total);
    return;
  }
  const uint32_t rest = length - 8;
  put_symbol(c, value >> rest, (value >> rest) + 1, ((total - 1) >> rest) + 1);
  put_bits(c, value & ((1u << rest) - 1), rest);
}

// Writes the packet: the shortest number that is inside the range, zeros, and the bits from the end.
static RARE void coder_finish(coder_t *c, uint8_t *out, uint32_t size)
{
  int32_t bits = 32 - (int32_t)bit_length(c->range);
  uint32_t mask = 0x7FFFFFFFu >> bits;
  uint32_t end = (c->low + mask) & ~mask;
  if ((end | mask) >= c->low + c->range)
  {
    ++bits;
    mask >>= 1;
    end = (c->low + mask) & ~mask;
  }
  for (; bits > 0; bits -= 8)
  {
    coder_shift(c, end >> 23);
    end = end << 8 & 0x7FFFFFFF;
  }
  coder_shift(c, 0); // Writes what was held back.
  const uint32_t head = (uint32_t)min_i((int32_t)c->head_size, (int32_t)(size - c->tail_size));
  memcpy(out, c->head_bytes, head);
  memset(out + head, 0, size - head);
  for (uint32_t i = 0; i < c->tail_size; ++i)
  {
    out[size - 1 - i] = c->tail_bytes[i];
  }
  if (c->tail_bits)
  {
    out[size - 1 - c->tail_size] |= (uint8_t)c->tail;
  }
}

// ---------------------------------------------------------------------------------------
// The encoder.
// ---------------------------------------------------------------------------------------

typedef struct
{
  uint32_t period;
  uint32_t strength; // 0 is off, 8 subtracts three quarters.
} pitch_t;

// One Opus stream: a channel, or two that are coded together.
typedef struct
{
  uint32_t channels;
  uint32_t inputs[2]; // Which channels of the caller it codes.
  uint32_t bands;     // Fewer at low bitrates.
  uint32_t bandwidth; // As the first byte of a packet names it: 0 has the fewest bands, 3 has all.
  float budget;       // The average size of a packet, in bits.

  float last[2];                              // The last sample of the input.
  float signal[2][HISTORY + OVERLAP + FRAME]; // Before the pitch filter.
  float filtered[2][OVERLAP];                 // The end of the last frame after it.
  pitch_t pitch;                              // Of the last frame.
  float levels[2][BANDS];                     // Of the last frame, as the decoder has them.
  uint32_t seed;                              // The range at the end of the last frame, from which noise is made.
  uint32_t dual;                              // Whether the channels were coded apart in the last frame,
  uint32_t shaped;                            // and how many bands had a shape.
} stream_t;

struct hme_opus
{
  uint32_t channels, stream_count, pair_count;
  uint8_t mapping[HME_AUDIO_MAX_CHANNELS];
  hme_mdct *long_mdct, *short_mdct;
  float window[OVERLAP];
  // See half_of. It is the same with places and pulses exchanged, so the first index is the smaller one.
  uint32_t combinations[COMBINATION_ROWS][COMBINATION_COLUMNS];
  // What a vector of a size costs with 0, 1, ... steps of pulses, and how many of those steps exist.
  uint16_t costs[MAX_WIDTH + 1][PULSE_STEPS + 1];
  uint8_t step_counts[MAX_WIDTH + 1];
  // Of each band: what the decoder's last filter does to its energy, how much of its sound masks what is in the
  // next band above and below, and the noise that it masks itself and that cannot be heard in silence.
  float emphasis[BANDS], upward[BANDS], downward[BANDS], share[BANDS], quiet[BANDS];
  stream_t *streams;
};

// The number of pulses after some steps: 1, 2, ... 8, then four, eight, ... times as coarse.
static uint32_t pulses_of(uint32_t step) { return step < 8 ? step : (8 + (step & 7)) << ((step >> 3) - 1); }

// How many of the ways to put pulses into places have a positive number at the first place. With one pulse more
// it is how many have none or a negative number there, so both together are all ways.
static uint32_t half_of(const hme_opus *o, uint32_t places, uint32_t pulses)
{
  return places < pulses ? o->combinations[places][pulses] : o->combinations[pulses][places];
}

static uint32_t codewords(const hme_opus *o, uint32_t places, uint32_t pulses)
{
  return half_of(o, places, pulses) + half_of(o, places, pulses + 1);
}

static RARE void prepare_pulses(hme_opus *o)
{
  // u(a, b) = u(a - 1, b) + u(a, b - 1) + u(a - 1, b - 1). Sums that do not fit stay at the largest number.
  o->combinations[0][0] = 1;
  for (uint32_t a = 1; a < COMBINATION_ROWS; ++a)
  {
    for (uint32_t b = a; b < COMBINATION_COLUMNS; ++b)
    {
      const uint64_t sum = (uint64_t)half_of(o, a - 1, b) + half_of(o, a, b - 1) + half_of(o, a - 1, b - 1);
      o->combinations[a][b] = sum > UINT32_MAX ? UINT32_MAX : (uint32_t)sum;
    }
  }
  for (uint32_t n = 2; n <= MAX_WIDTH; ++n)
  {
    for (uint32_t step = 1; step <= PULSE_STEPS; ++step)
    {
      const uint32_t k = pulses_of(step);
      if (min_i((int32_t)n, (int32_t)k + 1) >= COMBINATION_ROWS || half_of(o, n, k + 1) > UINT32_MAX - half_of(o, n, k))
      {
        break;
      }
      o->costs[n][step] = (uint16_t)log2_eighths(codewords(o, n, k));
      o->step_counts[n] = (uint8_t)step;
    }
  }
}

// ---------------------------------------------------------------------------------------
// The shape of a band: a vector of length one, coded as a number of pulses at places of the band. If a
// vector needs more codewords than 32 bits can count, it is halved, and the ratio of the two halves coded.
//
// Everything here also calculates what the decoder will get, which later bands are filled from when they
// have no bits, and which shows how good a choice was.
// ---------------------------------------------------------------------------------------
typedef struct
{
  const hme_opus *o;
  coder_t *coder;
  int32_t left;       // Eighths of a bit that shapes can still use.
  uint32_t band;
  uint32_t intensity; // The first band in which a pair of channels has one shape.
  uint32_t seed;
  uint32_t blocks;    // 8 if they are short.
} shape_t;

static SMALL void scale_to(float *x, uint32_t n, float length)
{
  const float energy = dot(x, x, n) + 1e-15f;
  const float factor = length / sqrtf(energy);
  for (uint32_t i = 0; i < n; ++i)
  {
    x[i] *= factor;
  }
}

static SMALL void rotate_pairs(float *x, int32_t n, int32_t stride, float c, float s)
{
  for (int32_t i = 0; i < n - stride; ++i)
  {
    const float a = x[i], b = x[i + stride];
    x[i + stride] = c * b + s * a;
    x[i] = c * a - s * b;
  }
  for (int32_t i = n - 2 * stride - 1; i >= 0; --i)
  {
    const float a = x[i], b = x[i + stride];
    x[i + stride] = c * b + s * a;
    x[i] = c * a - s * b;
  }
}

// Smears few pulses over many places, so that they do not sound like tones. direction -1 is the decoder's.
static SMALL void rotate(float *x, uint32_t n, uint32_t blocks, uint32_t pulses, int direction)
{
  if (2 * pulses >= n)
  {
    return;
  }
  const float gain = (float)n / (float)(n + SMEARING * pulses);
  const float angle = (float)M_PI_4 * gain * gain, square = angle * angle;
  const float c = 1 - square / 2 * (1 - square / 12 * (1 - square / 30 * (1 - square / 56)));
  const float s = angle * (1 - square / 6 * (1 - square / 20 * (1 - square / 42)));
  int32_t stride = 0;
  if (n >= 8 * blocks)
  {
    // The square root of the size of a block, rounded.
    for (stride = 1; (uint32_t)(stride * stride + stride) * blocks + (blocks >> 2) < n; ++stride)
    {
    }
  }
  const int32_t size = (int32_t)(n / blocks);
  for (uint32_t i = 0; i < blocks; ++i, x += size)
  {
    if (direction < 0)
    {
      if (stride)
      {
        rotate_pairs(x, size, stride, s, c);
      }
      rotate_pairs(x, size, 1, c, s);
    }
    else
    {
      rotate_pairs(x, size, 1, c, -s);
      if (stride)
      {
        rotate_pairs(x, size, stride, s, -c);
      }
    }
  }
}

// Finds the point with `pulses` pulses whose direction is nearest to x, which has no negative values.
// Returns its squared length.
static SMALL float search_pulses(const float *x, uint32_t n, uint32_t pulses, float *points)
{
  float xy = 0, yy = 0;
  uint32_t left = pulses;
  memset(points, 0, n * sizeof *points);
  if (pulses > n / 2)
  {
    // Most of the way is a projection, from which the pulses that rounding down has left are added.
    float sum = 0;
    for (uint32_t i = 0; i < n; ++i)
    {
      sum += x[i];
    }
    if (sum > 1e-15f)
    {
      const float factor = ((float)pulses + 0.8f) / sum;
      for (uint32_t i = 0; i < n; ++i)
      {
        points[i] = floorf(x[i] * factor);
        yy += points[i] * points[i];
        xy += points[i] * x[i];
        left -= (uint32_t)points[i];
      }
    }
  }
  if (left > pulses || left > n + 3) // Rounding has gone too far, or there is nothing to go by.
  {
    memset(points, 0, n * sizeof *points);
    points[0] = (float)pulses;
    return (float)(pulses * pulses);
  }
  for (; left; --left)
  {
    // The next pulse goes where (xy + x)^2 / (yy + 2y + 1) is the largest.
    ++yy;
    f32x4 best = {-1, -1, -1, -1};
    i32x4 best_at = {0}, at = {0, 1, 2, 3};
    for (uint32_t i = 0; i < n; i += 4, at += 4)
    {
      const f32x4 p = xy + load(x + i), q = yy + 2 * load(points + i);
      const f32x4 score = p * p / q;
      const i32x4 better = score > best;
      best = (f32x4)(((i32x4)score & better) | ((i32x4)best & ~better));
      best_at = (at & better) | (best_at & ~better);
    }
    uint32_t lane = 0;
    for (uint32_t i = 1; i < 4; ++i)
    {
      if (best[i] > best[lane])
      {
        lane = i;
      }
    }
    const uint32_t place = (uint32_t)best_at[lane];
    xy += x[place];
    yy += 2 * points[place];
    points[place] += 1;
  }
  return yy;
}

// Codes a vector as pulses, and replaces it with what the decoder gets, which has the length `gain`.
// Returns a bit for every block that is not empty.
static SMALL uint32_t code_pulses(shape_t *s, float *x, uint32_t n, uint32_t pulses, uint32_t blocks, float gain)
{
  const hme_opus *o = s->o;
  float sizes[MAX_WIDTH + 4], points[MAX_WIDTH + 4];
  rotate(x, n, blocks, pulses, 1);
  for (uint32_t i = 0; i < n; ++i)
  {
    sizes[i] = fabsf(x[i]);
  }
  for (uint32_t i = n; i < n + 3; ++i)
  {
    // Where the search looks at four places and there are fewer, the others are never the best.
    sizes[i] = 0;
    points[i] = 1e30f;
  }
  const float factor = gain / sqrtf(search_pulses(sizes, n, pulses, points));

  // Codewords are sorted by the first place, then by the second, and so on: first positive numbers, then none,
  // then negative ones, and of each sign the larger ones first.
  uint32_t index = 0, left = pulses, mask = 0;
  const uint32_t size = n / blocks;
  for (uint32_t i = 0; i < n; ++i)
  {
    const uint32_t count = (uint32_t)points[i];
    if (x[i] < 0 && count)
    {
      index += half_of(o, n - i, left + 1);
      points[i] = -points[i];
    }
    left -= count;
    index += half_of(o, n - i, left);
    mask |= (uint32_t)(count > 0) << i / size;
    x[i] = points[i] * factor;
  }
  put_uniform(s->coder, index, codewords(o, n, pulses));
  rotate(x, n, blocks, pulses, -1);
  return mask;
}

// cos(pi / 2 * angle / 16384) * 32768 with the polynomial of the format, which every decoder calculates in
// integers because the number of bits depends on it.
static int32_t multiply_15(int32_t a, int32_t b) { return (a * b + 16384) >> 15; }

static int32_t cosine_15(int32_t angle)
{
  const int32_t square = (angle * angle + 4096) >> 13;
  return 32768 - square + multiply_15(square, multiply_15(square, 8277 + multiply_15(-626, square)) - 7651);
}

// log2(side / mid) * 2048.
static int32_t log2_ratio(int32_t side, int32_t mid)
{
  const int32_t side_length = (int32_t)bit_length((uint32_t)side), mid_length = (int32_t)bit_length((uint32_t)mid);
  side <<= 15 - side_length;
  mid <<= 15 - mid_length;
  return (side_length - mid_length) * 2048 + multiply_15(side, multiply_15(side, -2597) + 7932) -
         multiply_15(mid, multiply_15(mid, -2597) + 7932);
}

// How two halves of a vector, or the mean and the difference of two channels, share the length and the bits.
typedef struct
{
  int32_t angle;      // From 0, where all is in the first, to 16384, where all is in the second.
  float lengths[2];
  int32_t difference; // Eighths of a bit that the second gets more than the first.
} split_t;

static SMALL split_t split_at(int32_t angle, uint32_t n)
{
  if (angle == 0 || angle == 16384)
  {
    return (split_t){angle, {angle == 0, angle != 0}, angle ? 16384 : -16384};
  }
  const int32_t first = cosine_15(angle), second = cosine_15(16384 - angle);
  return (split_t){angle, {(float)first / 32768, (float)second / 32768},
                   multiply_15((int32_t)(n - 1) << 7, log2_ratio(second, first))};
}

// The blocks that can be filled, if one of the two has nothing: the lower bits are for the first.
static uint32_t split_fill(uint32_t fill, uint32_t blocks, int32_t angle)
{
  const uint32_t all = (1u << blocks) - 1;
  return angle == 0 ? fill & all : angle == 16384 ? fill & all << blocks : fill;
}

// The two parts are coded in the order of their bits, and what the first does not need, the second can have.
static void pass_on(int32_t bits[2], uint32_t from, int32_t used, int32_t angle)
{
  const int32_t spare = bits[from] - used;
  if (spare > 3 * BIT && angle != (from ? 16384 : 0))
  {
    bits[!from] += spare - 3 * BIT;
  }
}

// Into how many steps the angle is divided.
static SMALL int32_t angle_steps(uint32_t band, int32_t level, uint32_t n, int32_t bits)
{
  static const uint16_t roots[8] = {16384, 17866, 19483, 21247, 23170, 25267, 27554, 30048}; // 2^(14 + i / 8)
  const int32_t reserve = (int32_t)log2_eighths(EDGES[band + 1] - EDGES[band]) + level * BIT;
  const int32_t freedom = 2 * (int32_t)n - 1;
  const int32_t fair = (bits + freedom * (reserve / 2 - 4)) / freedom;
  const int32_t share = min_i(min_i(bits - reserve - 4 * BIT, fair), 8 * BIT);
  if (share < BIT / 2)
  {
    return 1;
  }
  return ((roots[share & 7] >> (14 - (share >> 3))) + 1) >> 1 << 1;
}

static SMALL int32_t angle_between(float first, float second)
{
  return (int32_t)floorf(0.5f + 16384 * (float)M_2_PI * atan2f(sqrtf(second), sqrtf(first)));
}

// Codes a vector of one channel. fold is what fills it if there are no bits, or NULL for noise; fill has a bit
// for every block in which fold has something. Returns a bit for every block that is not empty.
static SMALL uint32_t code_part(shape_t *s, float *x, uint32_t n, int32_t bits, uint32_t blocks, const float *fold,
                                int32_t level, float gain, uint32_t fill)
{
  const uint16_t *costs = s->o->costs[n];
  const uint32_t most = s->o->step_counts[n];
  if (level >= 0 && n > 2 && bits > costs[most] + 11)
  {
    const uint32_t half = n / 2, blocks_before = blocks;
    --level;
    if (blocks == 1)
    {
      fill = (fill & 1) | fill << 1;
    }
    blocks = (blocks + 1) >> 1;

    const int32_t steps = angle_steps(s->band, level, half, bits);
    const int32_t exact = steps * angle_between(dot(x, x, half), dot(x + half, x + half, half));
    const int32_t step = steps == 1 ? 0 : (exact + 8192) >> 14;
    const uint32_t before = coder_eighths(s->coder);
    if (steps > 1)
    {
      if (blocks_before > 1)
      {
        put_uniform(s->coder, (uint32_t)step, (uint32_t)steps + 1);
      }
      else
      {
        // Equal halves are the most likely, and the probability falls to both sides in a line.
        const int32_t middle = steps / 2, total = (middle + 1) * (middle + 1), above = steps + 1 - step;
        const int32_t weight = step <= middle ? step + 1 : above;
        const int32_t from = step <= middle ? step * (step + 1) / 2 : total - above * (above + 1) / 2;
        put_symbol(s->coder, (uint32_t)from, (uint32_t)(from + weight), (uint32_t)total);
      }
    }
    split_t split = split_at(step * 16384 / steps, half);
    const int32_t used = (int32_t)(coder_eighths(s->coder) - before);
    bits -= used;
    s->left -= used;
    fill = split_fill(fill, blocks, split.angle);
    if (blocks_before > 1 && split.angle % 16384)
    {
      // Blocks that are quieter get more than they would deserve, as little masks their noise.
      split.difference = split.angle > 8192 ? split.difference - (split.difference >> (4 - level))
                                            : min_i(0, split.difference + ((int32_t)half * BIT >> (5 - level)));
    }
    int32_t shares[2] = {clamp_i((bits - split.difference) / 2, 0, bits)};
    shares[1] = bits - shares[0];
    const uint32_t first = shares[0] < shares[1];
    uint32_t mask = 0;
    for (uint32_t i = 0; i < 2; ++i)
    {
      const uint32_t part = first ^ i;
      const int32_t left = s->left;
      mask |= code_part(s, x + part * half, half, shares[part], blocks, fold ? fold + part * half : NULL, level,
                        gain * split.lengths[part], fill >> part * blocks)
              << part * (blocks_before / 2);
      pass_on(shares, part, left - s->left, split.angle);
    }
    return mask;
  }

  // The number of pulses whose cost is nearest to the bits.
  uint32_t step = 0;
  while (step < most && costs[step] < bits)
  {
    ++step;
  }
  if (step && bits - costs[step - 1] <= costs[step] - bits)
  {
    --step;
  }
  while (step && s->left < costs[step])
  {
    --step;
  }
  if (step)
  {
    s->left -= costs[step];
    return code_pulses(s, x, n, pulses_of(step), blocks, gain);
  }

  const uint32_t all = (1u << blocks) - 1;
  fill &= all;
  if (!fill)
  {
    memset(x, 0, n * sizeof *x);
    return 0;
  }
  for (uint32_t i = 0; i < n; ++i)
  {
    // What fills a band gets a little noise too, in case that it is empty.
    s->seed = s->seed * 1664525u + 1013904223u;
    x[i] = fold ? fold[i] + (s->seed & 0x8000 ? 1.0f / 256 : -1.0f / 256) : (float)((int32_t)s->seed >> 20);
  }
  scale_to(x, n, gain);
  return fold ? fill : all;
}

// Sums and differences of neighbors that are `stride` apart: half of the resolution in frequency becomes
// twice that in time, or the other way round. It is its own inverse.
static SMALL void exchange_resolution(float *x, uint32_t n, uint32_t stride)
{
  for (uint32_t i = 0; i < n * stride; i += 2 * stride)
  {
    for (uint32_t j = i; j < i + stride; ++j)
    {
      const float a = (float)M_SQRT1_2 * x[j], b = (float)M_SQRT1_2 * x[j + stride];
      x[j] = a + b;
      x[j + stride] = a - b;
    }
  }
}

// Moves coefficients from the order of frequency to that of time, or back. If the blocks come from
// exchange_resolution, their order is not that of time, and the table has it.
static SMALL void order_by_time(float *x, uint32_t n, uint32_t blocks, int exchanged, int back)
{
  static const uint8_t orders[2][8] = {{3, 0, 2, 1}, {7, 0, 4, 3, 6, 1, 5, 2}};
  float copy[MAX_WIDTH];
  memcpy(copy, x, n * blocks * sizeof *x);
  for (uint32_t i = 0; i < blocks; ++i)
  {
    const uint32_t block = (exchanged ? orders[blocks == 8][i] : i) * n;
    for (uint32_t j = 0; j < n; ++j)
    {
      if (back)
      {
        x[j * blocks + i] = copy[block + j];
      }
      else
      {
        x[block + j] = copy[j * blocks + i];
      }
    }
  }
}

// Codes a band of one channel, or of mid or side. resolution is one of RESOLUTIONS. filler gets what later
// bands can be filled from, if not NULL.
static SMALL uint32_t code_band(shape_t *s, float *x, uint32_t n, int32_t bits, const float *fold, int32_t resolution,
                                float *filler, float gain, uint32_t fill)
{
  float changed[MAX_WIDTH];
  uint32_t blocks = s->blocks, size = n / blocks;
  const uint32_t joined = (uint32_t)max_i(resolution, 0);
  const uint32_t divided = size % 2 ? 0 : (uint32_t)max_i(-resolution, 0); // Single coefficients stay.
  if (fold && (resolution || blocks > 1))
  {
    memcpy(changed, fold, n * sizeof *fold);
    fold = changed;
  }
  for (uint32_t i = 0; i < joined; ++i)
  {
    exchange_resolution(x, n >> i, 1u << i);
    if (fold)
    {
      exchange_resolution(changed, n >> i, 1u << i);
    }
    // One bit for each two blocks.
    fill |= fill >> 1;
    fill = (fill & 1) | (fill >> 1 & 2) | (fill >> 2 & 4) | (fill >> 3 & 8);
  }
  blocks >>= joined;
  size <<= joined;
  for (uint32_t i = 0; i < divided; ++i)
  {
    exchange_resolution(x, size, blocks);
    if (fold)
    {
      exchange_resolution(changed, size, blocks);
    }
    fill |= fill << blocks;
    blocks <<= 1;
    size >>= 1;
  }
  const uint32_t interleaved = blocks << joined, exchanged = s->blocks == 1;
  if (blocks > 1)
  {
    order_by_time(x, n / interleaved, interleaved, exchanged, 0);
    if (fold)
    {
      order_by_time(changed, n / interleaved, interleaved, exchanged, 0);
    }
  }

  uint32_t mask = code_part(s, x, n, bits, blocks, fold, LEVELS, gain, fill);

  if (blocks > 1)
  {
    order_by_time(x, n / interleaved, interleaved, exchanged, 1);
  }
  for (uint32_t i = 0; i < divided; ++i)
  {
    blocks >>= 1;
    size <<= 1;
    mask |= mask >> blocks;
    exchange_resolution(x, size, blocks);
  }
  for (uint32_t i = 0; i < joined; ++i)
  {
    // Two bits for each block that was joined.
    mask = (mask & 1) | (mask & 2) << 1 | (mask & 4) << 2 | (mask & 8) << 3;
    mask |= mask << 1;
    exchange_resolution(x, n >> i, 1u << i);
  }
  if (filler)
  {
    const float factor = sqrtf((float)n);
    for (uint32_t i = 0; i < n; ++i)
    {
      filler[i] = factor * x[i];
    }
  }
  return mask & ((1u << s->blocks) - 1);
}

// Two channels are coded as their mean and difference, whose lengths follow from an angle, which is a number of
// steps, or in the upper bands as one shape for both.
static SMALL uint32_t code_pair(shape_t *s, float *x, float *y, uint32_t n, int32_t bits, const float *fold,
                                int32_t resolution, float *filler, uint32_t fill, const float loudness[2],
                                int32_t step, int32_t steps)
{
  const uint32_t before = coder_eighths(s->coder);
  uint32_t opposite = 0;
  if (steps > 1)
  {
    // More difference than mean is three times less likely than the other way round.
    const int32_t half = steps / 2, common = 3 * (half + 1);
    const int32_t from = step <= half ? 3 * step : common + step - half - 1;
    put_symbol(s->coder, (uint32_t)from, (uint32_t)(from + (step <= half ? 3 : 1)), (uint32_t)(common + half));
  }
  else if (bits > 2 * BIT && s->left > 2 * BIT)
  {
    opposite = dot(x, y, n) < 0;
    put_flag(s->coder, opposite, 2);
  }
  const split_t split = split_at(step * 16384 / steps, n);
  const float sign = opposite ? -1 : 1;
  for (uint32_t i = 0; i < n; ++i)
  {
    // One shape for both is most like that of the louder channel.
    const float a = x[i], b = y[i];
    x[i] = split.angle ? a + b : loudness[0] * a + sign * loudness[1] * b;
    y[i] = b - a;
  }
  const int32_t used = (int32_t)(coder_eighths(s->coder) - before);
  bits -= used;
  s->left -= used;
  fill = split_fill(fill, s->blocks, split.angle);
  int32_t shares[2] = {clamp_i((bits - split.difference) / 2, 0, bits)};
  shares[1] = bits - shares[0];
  const uint32_t first = shares[0] < shares[1];
  uint32_t mask = 0;
  for (uint32_t i = 0; i < 2; ++i)
  {
    // Only the mean can be filled, and fills later bands.
    const uint32_t part = first ^ i;
    const int32_t left = s->left;
    mask |= code_band(s, part ? y : x, n, shares[part], part ? NULL : fold, resolution, part ? NULL : filler,
                      part ? split.lengths[1] : 1, fill >> part * s->blocks);
    pass_on(shares, part, left - s->left, split.angle);
  }

  const float length = split.lengths[0], mixed = 2 * length * dot(x, y, n), both = length * length + dot(y, y, n);
  const uint32_t alike = both - mixed < 6e-4f || both + mixed < 6e-4f;
  const float x_factor = alike ? 1 : 1 / sqrtf(both - mixed), y_factor = alike ? 1 : 1 / sqrtf(both + mixed);
  for (uint32_t i = 0; i < n; ++i)
  {
    const float a = alike ? x[i] : length * x[i], b = alike ? 0 : y[i];
    x[i] = x_factor * (a - b);
    y[i] = sign * y_factor * (a + b);
  }
  return mask;
}

// ---------------------------------------------------------------------------------------
// How the bits of a packet are shared. The decoder repeats this, so every rounding is prescribed.
// ---------------------------------------------------------------------------------------
typedef struct
{
  // Set by the caller.
  uint32_t channels, bands;
  int32_t boosts[BANDS]; // Extra eighths of a bit.
  int32_t tilt;          // 0 (more for low bands) to 10.
  uint32_t intensity;    // The first band with one shape for both channels: at first the end, as others gain nothing.
  uint32_t dual;         // Channels are coded apart below that.
  uint32_t usual;        // The number of bands that had a shape in the last frame.
  // The result.
  int32_t shape[BANDS]; // Eighths of a bit for all channels.
  int32_t fine[BANDS];  // Bits per channel that refine the level.
  uint32_t late[BANDS]; // Whether a band comes second when the last bits are given to levels.
  int32_t balance;      // What is left, in eighths.
  uint32_t shaped;      // The number of bands that have a shape.
} allocation_t;

// What a band gets at a quality, in steps of 1/64 between those of the table, before limits.
static SMALL int32_t share_at(const allocation_t *a, uint32_t band, int32_t quality)
{
  const int32_t size = (int32_t)(a->channels * width_of(band)), row = quality >> 6;
  const int32_t tilt = (int32_t)(a->channels * (EDGES[band + 1] - EDGES[band]) * (a->bands - 1 - band)) *
                       (a->tilt - 5 - LEVELS);
  int32_t low = size * ALLOCATION[row][band] >> 2;
  int32_t high = size * (row + 1 < QUALITIES ? ALLOCATION[row + 1][band] : CAPS[a->channels - 1][band] + 64) >> 2;
  low = low ? max_i(0, low + tilt) : 0;
  high = high ? max_i(0, high + tilt) : 0;
  low += row ? a->boosts[band] : 0;
  high += a->boosts[band];
  return low + (max_i(0, high - low) * (quality & 63) >> 6);
}

// The first step that a boost has, and each further one.
static int32_t boost_step(const allocation_t *a, uint32_t band)
{
  const int32_t n = (int32_t)(a->channels * width_of(band));
  return min_i(n * BIT, max_i(6 * BIT, n));
}

// With less than this a band gets no shape.
static int32_t least_share(const allocation_t *a, uint32_t band)
{
  return max_i((int32_t)a->channels * BIT, (int32_t)width_of(band) * 3 * BIT >> 4);
}

static int32_t most_share(const allocation_t *a, uint32_t band)
{
  return (int32_t)(a->channels * width_of(band)) * (CAPS[a->channels - 1][band] + 64) >> 2;
}

// Fills `shape` for a quality, and returns the sum. From the top, bands get at most a bit for the level until
// one of them has enough for a shape.
static SMALL int32_t share_all(allocation_t *a, int32_t quality)
{
  const int32_t level = (int32_t)a->channels * BIT;
  int32_t sum = 0, enough = 0;
  for (int32_t band = (int32_t)a->bands - 1; band >= 0; --band)
  {
    int32_t share = share_at(a, (uint32_t)band, quality);
    enough |= share >= least_share(a, (uint32_t)band);
    if (!enough)
    {
      share = share >= level ? level : 0;
    }
    a->shape[band] = min_i(share, most_share(a, (uint32_t)band));
    sum += a->shape[band];
  }
  return sum;
}

// The best quality for which `total` eighths of a bit are enough.
static SMALL int32_t find_quality(allocation_t *a, int32_t total)
{
  int32_t low = 0, high = QUALITIES * 64 - 1;
  while (low < high)
  {
    const int32_t middle = (low + high + 1) >> 1;
    if (share_all(a, middle) > total)
    {
      high = middle - 1;
    }
    else
    {
      low = middle;
    }
  }
  return low;
}

// Spreads `total` eighths of a bit over the bands, and codes the choices that belong to it.
static RARE void allocate(allocation_t *a, int32_t total, coder_t *coder)
{
  const int32_t channels = (int32_t)a->channels, level = channels * BIT;
  total = max_i(total, 0);
  const int32_t skip_cost = total >= BIT ? BIT : 0;
  total -= skip_cost;
  int32_t intensity_cost = 0, dual_cost = 0;
  if (channels == 2)
  {
    intensity_cost = (int32_t)log2_eighths(a->bands + 1);
    if (intensity_cost > total)
    {
      intensity_cost = 0;
    }
    else
    {
      total -= intensity_cost;
      dual_cost = total >= BIT ? BIT : 0;
      total -= dual_cost;
    }
  }

  int32_t sum = share_all(a, find_quality(a, total));

  // Bands at the top that have too few bits for a good shape can give them to the others. Those below the
  // last boosted one must stay.
  uint32_t last_boosted = 0, shaped = a->bands;
  for (uint32_t band = 1; band < a->bands; ++band)
  {
    last_boosted = a->boosts[band] > 0 ? band : last_boosted;
  }
  for (;; --shaped)
  {
    const uint32_t band = shaped - 1;
    if (band <= last_boosted)
    {
      total += skip_cost;
      break;
    }
    const int32_t units = EDGES[shaped], start = EDGES[band], width = units - start;
    const int32_t each = (total - sum) / units, rest = (total - sum) - each * units;
    int32_t bits = a->shape[band] + each * width + max_i(rest - start, 0);
    if (bits >= max_i(least_share(a, band), level + BIT))
    {
      const int32_t wanted = (band < a->usual ? 7 : 9) * width * BLOCKS * BIT >> 4;
      put_flag(coder, bits > wanted, 1);
      if (bits > wanted)
      {
        break;
      }
      sum += BIT;
      bits -= BIT;
    }
    sum -= a->shape[band] + intensity_cost;
    if (intensity_cost)
    {
      intensity_cost = (int32_t)log2_eighths(band + 1);
    }
    a->shape[band] = bits >= level ? level : 0;
    sum += intensity_cost + a->shape[band];
  }
  a->shaped = shaped;

  if (intensity_cost)
  {
    a->intensity = (uint32_t)min_i((int32_t)a->intensity, (int32_t)shaped);
    put_uniform(coder, a->intensity, shaped + 1);
  }
  else
  {
    a->intensity = 0;
  }
  if (a->intensity == 0)
  {
    total += dual_cost;
    dual_cost = 0;
  }
  if (dual_cost)
  {
    put_flag(coder, a->dual, 1);
  }
  else
  {
    a->dual = 0;
  }

  const int32_t units = EDGES[shaped], each = (total - sum) / units;
  int32_t rest = (total - sum) - each * units;
  int32_t carried = 0;
  for (uint32_t band = 0; band < shaped; ++band)
  {
    const int32_t width = EDGES[band + 1] - EDGES[band], n = width * BLOCKS;
    const int32_t extra = min_i(rest, width);
    rest -= extra;
    int32_t bits = a->shape[band] + each * width + extra + carried;
    int32_t excess = max_i(bits - most_share(a, band), 0);
    bits -= excess;

    // Split between the refinement of the level and the shape. A pair has one more degree of freedom.
    const int32_t freedom = channels * n + (channels == 2 && !a->dual && band < a->intensity);
    const int32_t log = freedom * ((int32_t)log2_eighths((uint32_t)width) + LEVELS * BIT);
    int32_t offset = (log >> 1) - freedom * 21;
    if (bits + offset < freedom * 2 * BIT)
    {
      offset += log >> 2;
    }
    else if (bits + offset < freedom * 3 * BIT)
    {
      offset += log >> 3;
    }
    int32_t fine = max_i(0, (bits + offset + freedom * BIT / 2) / (freedom * BIT));
    if (channels * fine > bits >> 3)
    {
      fine = bits / channels >> 3;
    }
    fine = min_i(fine, MAX_FINE);
    a->late[band] = fine * freedom * BIT >= bits + offset;
    bits -= fine * level;

    // What does not fit goes to the level, and then to the next band.
    if (excess > 0)
    {
      const int32_t more = min_i(excess / level, MAX_FINE - fine);
      fine += more;
      a->late[band] = more * level >= excess - carried;
      excess -= more * level;
    }
    carried = excess;
    a->shape[band] = bits;
    a->fine[band] = fine;
  }
  a->balance = carried;
  for (uint32_t band = shaped; band < a->bands; ++band)
  {
    a->fine[band] = a->shape[band] / level;
    a->shape[band] = 0;
    a->late[band] = a->fine[band] < 1;
  }
}

// ---------------------------------------------------------------------------------------
// The levels of the bands: logarithms to the base of 2, less what is usual for the band.
// ---------------------------------------------------------------------------------------

// Codes a difference that is most likely 0. If it is so large that the probabilities have an end, it is
// changed to the largest that can be coded.
static RARE int32_t put_difference(coder_t *c, int32_t value, uint32_t zero, uint32_t decay)
{
  if (!value)
  {
    put_symbol(c, 0, zero, 32768);
    return value;
  }
  const uint32_t negative = value < 0, size = (uint32_t)(negative ? -value : value);
  uint32_t from = zero, part = (32768 - 32 - zero) * (16384 - decay) >> 15, i = 1;
  for (; part && i < size; ++i)
  {
    from += 2 * part + 2;
    part = 2 * part * decay >> 15;
  }
  if (!part)
  {
    const uint32_t further = (uint32_t)min_i((int32_t)(size - i), (int32_t)((32768 - from + negative) >> 1) - 1);
    from += 2 * further;
    i += further;
  }
  from += negative ? 0 : part + 1;
  put_symbol(c, from, from + part + 1, 32768);
  return negative ? -(int32_t)i : (int32_t)i;
}

// Codes levels in steps of 6 dB. `levels` has those of the last frame, and gets the new ones; `errors` gets what
// is missing. alone: without a prediction from the last frame.
static RARE void code_levels(coder_t *c, uint32_t channels, uint32_t bands, const float wanted[2][BANDS],
                             float levels[2][BANDS], float errors[2][BANDS], uint32_t alone, uint32_t size)
{
  const float before_factor = alone ? 0 : 0.5f, below_factor = 1 - (alone ? 4915 : 6554) / 32768.0f;
  const int32_t budget = (int32_t)size * 8;
  float below[2] = {0};
  if ((int32_t)coder_bits(c) + 3 <= budget)
  {
    put_flag(c, alone, 3);
  }
  for (uint32_t band = 0; band < bands; ++band)
  {
    for (uint32_t channel = 0; channel < channels; ++channel)
    {
      const float before = max_f(levels[channel][band], -9);
      const float expected = before_factor * before + below[channel];
      const float difference = wanted[channel][band] - expected;
      const int32_t left = budget - (int32_t)coder_bits(c);
      int32_t value = (int32_t)floorf(difference + 0.5f);
      const int32_t spare = left - 3 * (int32_t)(channels * (bands - band));
      if (band && spare < 30)
      {
        value = min_i(value, spare < 24 ? 1 : value);
        value = max_i(value, spare < 16 ? -1 : value);
      }
      if (left >= 15)
      {
        value = put_difference(c, value, LAPLACE[alone][band][0] * 128u, LAPLACE[alone][band][1] * 64u);
      }
      else if (left >= 2)
      {
        value = clamp_i(value, -1, 1);
        const uint32_t from = value == 0 ? 0 : value < 0 ? 2 : 3;
        put_symbol(c, from, value ? from + 1 : 2, 4);
      }
      else if (left >= 1)
      {
        value = clamp_i(value, -1, 0);
        put_flag(c, value < 0, 1);
      }
      else
      {
        value = -1;
      }
      errors[channel][band] = difference - (float)value;
      levels[channel][band] = expected + (float)value;
      below[channel] += below_factor * (float)value;
    }
  }
}

static RARE void refine_level(coder_t *c, float *level, float *error, int32_t done, int32_t bits)
{
  const float steps = (float)(1 << bits), scale = 1.0f / (float)(1 << done);
  const int32_t value = clamp_i((int32_t)floorf((*error / scale + 0.5f) * steps), 0, (1 << bits) - 1);
  put_bits(c, (uint32_t)value, (uint32_t)bits);
  const float offset = (((float)value + 0.5f) / steps - 0.5f) * scale;
  *level += offset;
  *error -= offset;
}

// ---------------------------------------------------------------------------------------
// The pitch filter. It subtracts what repeats after a period, and the decoder adds it again, which also moves
// noise from between the harmonics of a sound to where they are.
// ---------------------------------------------------------------------------------------

// signal has HISTORY samples before those that matter.
static RARE pitch_t find_pitch(const float *signal)
{
  enum
  {
    PART = 4,
    SIZE = (OVERLAP + FRAME) / PART,
    BEFORE = HISTORY / PART,
  };
  // First at a quarter of the rate, which is enough to find about where it is.
  float coarse[BEFORE + SIZE];
  for (uint32_t i = 0; i < BEFORE + SIZE; ++i)
  {
    const float *x = signal + i * PART;
    coarse[i] = x[0] + x[1] + x[2] + x[3];
  }
  const float *x = coarse + BEFORE;
  float values[MAX_PERIOD / PART + 1] = {0}, best = 0, square = dot(x - 4, x - 4, SIZE) + 1;
  int32_t at = 0;
  for (int32_t period = 4; period < MAX_PERIOD / PART; ++period)
  {
    const float across = max_f(dot(x, x - period, SIZE), 0);
    values[period] = across * across / square;
    if (values[period] > best)
    {
      best = values[period];
      at = period;
    }
    square = max_f(square + x[-period - 1] * x[-period - 1] - x[SIZE - period - 1] * x[SIZE - period - 1], 1);
  }
  if (best < (dot(x, x, SIZE) + 1) * PITCH_LEAST * PITCH_LEAST)
  {
    return (pitch_t){0};
  }

  // Then exactly. Multiples of a period fit as well, so shorter ones only have to be about as good.
  x = signal + HISTORY;
  const float energy = dot(x, x, OVERLAP + FRAME) + 1;
  pitch_t pitch = {0};
  float found = 0, found_gain = 0;
  for (int32_t divisor = 1; divisor <= 8 && at * PART / divisor >= MIN_PERIOD; ++divisor)
  {
    const int32_t middle = at * PART / divisor, last = min_i(MAX_PERIOD, middle + PART - 1), near = middle / PART;
    float most = 0, gain = 0;
    uint32_t period = 0;
    if (max_f(values[near], values[near + 1]) < best * 0.6f)
    {
      continue;
    }
    for (int32_t i = max_i(MIN_PERIOD, middle - PART + 1); i <= last; ++i)
    {
      const float across = max_f(dot(x, x - i, OVERLAP + FRAME), 0);
      const float before = dot(x - i, x - i, OVERLAP + FRAME) + 1, value = across * across / before;
      if (value > most)
      {
        most = value;
        gain = across / before;
        period = (uint32_t)i;
      }
    }
    if (most > found * 0.8f)
    {
      found = max_f(found, most);
      found_gain = gain;
      pitch.period = period;
    }
  }
  if (found >= energy * PITCH_LEAST * PITCH_LEAST)
  {
    pitch.strength = (uint32_t)clamp_i((int32_t)(found_gain * PITCH_PART / 0.09375f + 0.5f), 0, 8);
  }
  return pitch;
}

// Filters the new samples of a frame, first more and more with the new filter and less and less with the last.
static RARE void filter_pitch(const hme_opus *o, const float *x, float *y, pitch_t last, pitch_t next)
{
  const float last_gain = 0.09375f * (float)last.strength, next_gain = 0.09375f * (float)next.strength;
  const float *p = x - max_i((int32_t)last.period, MIN_PERIOD), *q = x - max_i((int32_t)next.period, MIN_PERIOD);
  for (int32_t i = 0; i < FRAME; ++i)
  {
    const float rise = i < OVERLAP ? o->window[i] * o->window[i] : 1;
    const float before = TAPS[0] * p[i] + TAPS[1] * (p[i - 1] + p[i + 1]) + TAPS[2] * (p[i - 2] + p[i + 2]);
    const float after = TAPS[0] * q[i] + TAPS[1] * (q[i - 1] + q[i + 1]) + TAPS[2] * (q[i - 2] + q[i + 2]);
    y[i] = x[i] - next_gain * rise * after - last_gain * (1 - rise) * before;
  }
}

// ---------------------------------------------------------------------------------------
// The spectrum, and in which resolution of time and frequency each band has the fewest large coefficients.
// ---------------------------------------------------------------------------------------

// One long block, or eight short ones, whose coefficients are interleaved.
static RARE void transform(hme_opus *o, const float *signal, uint32_t blocks, float *spectrum)
{
  const uint32_t n = FRAME / blocks, silent = (n - OVERLAP) / 2;
  float windowed[2 * FRAME], coefficients[FRAME];
  for (uint32_t block = 0; block < blocks; ++block, signal += n)
  {
    memset(windowed, 0, 2 * n * sizeof *windowed);
    memcpy(windowed + silent, signal, (n + OVERLAP) * sizeof *windowed);
    for (uint32_t i = 0; i < OVERLAP; ++i)
    {
      windowed[silent + i] *= o->window[i];
      windowed[silent + n + i] *= o->window[OVERLAP - 1 - i];
    }
    hme_mdct_forward(blocks > 1 ? o->short_mdct : o->long_mdct, windowed, coefficients);
    for (uint32_t i = 0; i < n; ++i)
    {
      spectrum[i * blocks + block] = coefficients[i] * (2.0f / (float)n);
    }
  }
}

// How much louder the noise of a long block would be, on average, than where the signal is even: the noise
// spreads over the whole block, and is heard where the signal is weak.
static RARE float unevenness(const float *signal)
{
  enum
  {
    STEP = 24,
    STEPS = (OVERLAP + FRAME) / STEP,
  };
  float energies[STEPS], a = 0, b = 0, sum = 0, mask = 0, ratio = 0;
  for (uint32_t i = 0; i < STEPS; ++i)
  {
    float energy = 1;
    for (uint32_t j = 0; j < STEP; ++j)
    {
      // The second difference, as only high frequencies start at once.
      const float x = signal[i * STEP + j], y = x - 2 * a + b;
      b = a;
      a = x;
      energy += y * y;
    }
    energies[i] = energy;
  }
  energies[0] = energies[1]; // Its first differences are with nothing.
  // A loud sound masks what comes within a few milliseconds after it, and much less of what was before.
  for (uint32_t i = 0; i < STEPS; ++i)
  {
    sum += energies[i];
    mask = max_f(energies[i], mask * 0.7f);
    energies[i] = mask;
  }
  mask = 0;
  for (uint32_t i = STEPS; i-- > 0;)
  {
    mask = max_f(energies[i], mask * 0.25f);
    ratio += min_f(sum / STEPS / mask, 1000);
  }
  return ratio / STEPS;
}

// About how many bits a vector needs if its noise has the energy 1 / fineness in every place.
static SMALL float shape_cost(const float *x, uint32_t n, float fineness)
{
  f32x4 sum = {0};
  for (uint32_t i = 0; i < n; i += 4)
  {
    // log2 from the exponent, and a parabola for the rest.
    const f32x4 v = load(x + i), y = 1 + v * v * fineness;
    const i32x4 bits = (i32x4)y, exponent = (bits >> 23) - 128;
    const f32x4 m = (f32x4)((bits & 0x7FFFFF) | 0x3F800000);
    sum += __builtin_convertvector(exponent, f32x4) + (-1.0f / 3 * m + 2) * m - 2.0f / 3;
  }
  return 0.5f * sum4(sum);
}

// What the format says of the resolutions: a set for the frame, and one of two choices for each band.
typedef struct
{
  uint32_t set;
  uint8_t choices[BANDS];
} resolutions_t;

static RARE void choose_resolutions(const float shapes[2][CODED], uint32_t channels, uint32_t bands, uint32_t blocks,
                                    resolutions_t *result)
{
  float costs[BANDS][2][2];
  const uint32_t transient = blocks > 1;
  const int32_t lowest = transient ? -1 : -3, highest = transient ? 3 : 0;
  for (uint32_t band = 0; band < bands; ++band)
  {
    const uint32_t n = width_of(band), start = EDGES[band] * BLOCKS;
    const float fineness = 4 * (float)n;
    float by_change[5] = {0}; // From the lowest to the highest change.
    for (uint32_t c = 0; c < channels; ++c)
    {
      float original[MAX_WIDTH], x[MAX_WIDTH];
      for (uint32_t i = 0; i < n; ++i)
      {
        const float a = shapes[0][start + i], b = channels == 2 ? shapes[1][start + i] : 0;
        original[i] = c ? a - b : a + b;
      }
      memcpy(x, original, n * sizeof *x);
      by_change[-lowest] += shape_cost(x, n, fineness);
      uint32_t size = n / blocks, now = blocks;
      for (int32_t change = -1; change >= lowest; --change)
      {
        if (size % 2 == 0)
        {
          exchange_resolution(x, size, now);
          size /= 2;
          now *= 2;
        }
        by_change[change - lowest] += shape_cost(x, n, fineness);
      }
      memcpy(x, original, n * sizeof *x);
      for (int32_t change = 1; change <= highest; ++change)
      {
        exchange_resolution(x, n >> (change - 1), 1u << (change - 1));
        by_change[change - lowest] += shape_cost(x, n, fineness);
      }
    }
    for (uint32_t i = 0; i < 4; ++i)
    {
      costs[band][i / 2][i % 2] = by_change[RESOLUTIONS[transient][i / 2][i % 2] - lowest];
    }
  }

  // The cheapest path through the bands, as a choice is coded as a change from the band before.
  float best = 1e30f;
  for (uint32_t set = 0; set < 2; ++set)
  {
    uint8_t turned[BANDS][2];
    const float turn = transient ? 4 : 5, stay = 0.1f;
    float paths[2] = {costs[0][set][0], costs[0][set][1] + turn - 1};
    for (uint32_t band = 1; band < bands; ++band)
    {
      const float before[2] = {paths[0], paths[1]};
      for (uint32_t to = 0; to < 2; ++to)
      {
        turned[band][to] = before[!to] + turn < before[to] + stay;
        paths[to] = costs[band][set][to] + (turned[band][to] ? before[!to] + turn : before[to] + stay);
      }
    }
    uint32_t at = paths[1] < paths[0];
    if (paths[at] < best)
    {
      best = paths[at];
      result->set = set;
      for (uint32_t band = bands; band-- > 1;)
      {
        result->choices[band] = (uint8_t)at;
        at ^= turned[band][at];
      }
      result->choices[0] = (uint8_t)at;
    }
  }
}

// ---------------------------------------------------------------------------------------
// What the ear needs, and how to get the bits to where it needs them.
// ---------------------------------------------------------------------------------------

// The quietest sound that can be heard in each band, in dB, if full scale is played at 96 dB (after Terhardt).
static const int8_t QUIET[BANDS] = {15, 8, 6, 4, 3, 3, 2, 1, 0, -2, -4, -5, -5, -3, 0, 2, 3, 5, 11, 26, 73};

static float from_decibels(float v) { return exp2f(v * 0.33219281f); }

static RARE void prepare_masks(hme_opus *o)
{
  float before = 0;
  for (uint32_t band = 0; band < BANDS; ++band)
  {
    // The distance to the band below in Bark, after Traunmueller. Sounds mask more of what is above them.
    const float middle = 100 * (float)(EDGES[band] + EDGES[band + 1]), bark = 26.81f * middle / (1960 + middle);
    o->upward[band] = from_decibels(-12 * (bark - before));
    o->downward[band] = from_decibels(-27 * (bark - before));
    before = bark;
    o->emphasis[band] = 1 / (1.7225f - 1.7f * (float)hme_sine(middle / 48000 + 0.25));
    o->share[band] = from_decibels(-MASKING_LOW + (MASKING_LOW - MASKING_HIGH) * (float)band / (BANDS - 1));
    o->quiet[band] = from_decibels((float)QUIET[band] - 6);
  }
}

// The noise that is masked in each band, as a part of the energy of the band, for the channel where it is less.
static RARE void find_masks(const hme_opus *o, const float amplitudes[2][BANDS], uint32_t channels, float masks[BANDS])
{
  for (uint32_t c = 0; c < channels; ++c)
  {
    float energies[BANDS], sums[BANDS], spread = 0;
    for (uint32_t band = 0; band < BANDS; ++band)
    {
      energies[band] = amplitudes[c][band] * amplitudes[c][band] * o->emphasis[band] + 1e-9f;
      spread *= o->upward[band];
      sums[band] = energies[band] + spread;
      spread += energies[band];
    }
    spread = 0;
    for (uint32_t band = BANDS; band-- > 0;)
    {
      const float mask = ((sums[band] + spread) * o->share[band] + o->quiet[band]) / energies[band];
      spread = (spread + energies[band]) * o->downward[band];
      masks[band] = c ? min_f(masks[band], mask) : mask;
    }
  }
}

// How far the shares are from what is wanted, in squared bits per coefficient, summed over the bands.
static SMALL float misfit(allocation_t *a, const float wanted[BANDS], float total, int32_t *quality)
{
  // The first boost costs 6 bits, the next ones less, and each further step a bit.
  int32_t price = 6;
  for (uint32_t band = 0; band < a->bands; ++band)
  {
    if (a->boosts[band])
    {
      total -= (float)(price - 1 + a->boosts[band] / boost_step(a, band));
      price = max_i(price - 1, 2);
    }
  }
  *quality = find_quality(a, (int32_t)(total * BIT));
  float sum = 0;
  for (uint32_t band = 0; band < a->bands; ++band)
  {
    const float share = (float)min_i(share_at(a, band, *quality), most_share(a, band)) / BIT;
    const float off = (share - wanted[band]) / (float)(a->channels * width_of(band));
    sum += off * off;
  }
  return sum;
}

// Finds the tilt and the boosts with which the shares come nearest to the bits that are wanted.
static RARE void fit_allocation(allocation_t *a, const float wanted[BANDS], float total)
{
  allocation_t best = *a;
  float least = 1e30f;
  int32_t quality = 0, now;
  for (a->tilt = 3; a->tilt <= 7; ++a->tilt)
  {
    const float off = misfit(a, wanted, total, &now);
    if (off < least)
    {
      least = off;
      best = *a;
      quality = now;
    }
  }
  // Boosts are what is missing at a lower quality.
  a->tilt = best.tilt;
  for (int32_t lower = quality; lower > quality - 96; lower -= 24)
  {
    for (uint32_t band = 0; band < a->bands; ++band)
    {
      const int32_t step = boost_step(a, band);
      a->boosts[band] = 0;
      const float missing = wanted[band] * BIT - (float)share_at(a, band, max_i(lower, 0));
      a->boosts[band] = (int32_t)(max_f(missing, 0) / (float)step + 0.3f) * step;
    }
    const float off = misfit(a, wanted, total, &now);
    if (off < least)
    {
      least = off;
      best = *a;
    }
  }
  *a = best;
}

// Chooses the size of the packet, whether channels are coded apart, the tilt, and the boosts. `side` is about how
// many bits are not for shapes. Returns the size in bytes.
static RARE uint32_t plan_bits(const hme_opus *o, const stream_t *s, const float shapes[2][CODED],
                               const float amplitudes[2][BANDS], uint32_t transient, float side, allocation_t *a)
{
  const uint32_t channels = s->channels;
  float masks[BANDS];
  find_masks(o, amplitudes, channels, masks);
  const float usual = max_f(s->budget - 47.5f * (float)(channels * s->bands) / BANDS, s->budget / 4);
  // How far noise has to be below what is masked so that sounds need the usual bits on average, from a parabola
  // that was fitted to measurements.
  const float finer = exp2f((sqrtf(max_f((channels == 2 ? 72 : 124) * usual - 8840, 0)) - 250) / 41);
  float needs[2][BANDS], sums[2] = {0};
  for (uint32_t band = 0; band < s->bands; ++band)
  {
    const uint32_t n = width_of(band), start = EDGES[band] * BLOCKS;
    const float *x = shapes[0] + start, *y = shapes[1] + start;
    if (!transient)
    {
      // The fourth powers are 3 / n for noise, and much more if few coefficients have most of the energy.
      float fourth = 0;
      for (uint32_t i = 0; i < n; ++i)
      {
        fourth += x[i] * x[i] * x[i] * x[i] + (channels == 2 ? y[i] * y[i] * y[i] * y[i] : 0);
      }
      masks[band] *= from_decibels(-TONALITY * clamp_f(log2f(fourth * (float)n / (float)(3 * channels)) / 4, 0, 1));
    }
    const float fineness = (float)n * finer / masks[band];
    needs[1][band] = shape_cost(x, n, fineness);
    if (channels == 2)
    {
      float sum[MAX_WIDTH], difference[MAX_WIDTH];
      for (uint32_t i = 0; i < n; ++i)
      {
        sum[i] = x[i] + y[i];
        difference[i] = x[i] - y[i];
      }
      needs[1][band] += shape_cost(y, n, fineness);
      needs[0][band] = shape_cost(sum, n, fineness / 2) + shape_cost(difference, n, fineness / 2);
      sums[0] += needs[0][band];
    }
    sums[1] += needs[1][band];
  }
  // Channels that have little in common are coded apart. It should not change too often.
  a->dual = channels == 2 && sums[1] < sums[0] * (s->dual ? 0.96f : 0.9f);
  const uint32_t apart = a->dual || channels == 1;

  const float target = clamp_f(usual + VARIATION * (sums[apart] - usual), usual / 2, usual * 3);
  const uint32_t size = (uint32_t)clamp_f((target + side) / 8, 2, min_f(MAX_FRAME_BYTES, s->budget * 3 / 8));
  const float total = max_f((float)size * 8 - side, 0);
  const int32_t quality = find_quality(a, (int32_t)(total * BIT));
  float wanted[BANDS];
  for (uint32_t band = 0; band < s->bands; ++band)
  {
    const float share = (float)min_i(share_at(a, band, quality), most_share(a, band)) / BIT;
    wanted[band] = share + ADAPTION * (needs[apart][band] * total / max_f(sums[apart], 1) - share);
  }
  fit_allocation(a, wanted, total);
  return size;
}

// ---------------------------------------------------------------------------------------
// A frame.
// ---------------------------------------------------------------------------------------

static RARE void code_shapes(const hme_opus *o, stream_t *s, coder_t *coder, uint32_t blocks, const allocation_t *a,
                             const int8_t resolutions[BANDS], int32_t total, float shapes[2][CODED],
                             const float amplitudes[2][BANDS])
{
  float fillers[2][CODED];
  uint8_t masks[BANDS][2];
  shape_t shape = {.o = o, .coder = coder, .intensity = a->intensity, .seed = s->seed, .blocks = blocks};
  const uint32_t channels = s->channels, all = (1u << blocks) - 1;
  int32_t balance = a->balance;
  uint32_t dual = a->dual, source = 0, rich = 1;
  for (uint32_t band = 0; band < s->bands; ++band)
  {
    const uint32_t start = EDGES[band] * BLOCKS, n = width_of(band);
    const int32_t used = (int32_t)coder_eighths(coder);
    balance -= band ? used : 0;
    shape.band = band;
    shape.left = total - used - 1;
    int32_t bits = 0;
    if (band < a->shaped)
    {
      const int32_t share = balance / min_i(3, (int32_t)(a->shaped - band));
      bits = clamp_i(min_i(shape.left + 1, a->shape[band] + share), 0, 16383);
    }

    // Bands without bits are filled from the last ones that had enough, or with noise.
    if (start >= n && (rich || !source))
    {
      source = band;
    }
    const float *folds[2] = {NULL, NULL};
    uint32_t fills[2] = {all, all};
    if (source)
    {
      const uint32_t from = (uint32_t)max_i(0, (int32_t)(EDGES[source] * BLOCKS) - (int32_t)n);
      fills[0] = fills[1] = 0;
      for (uint32_t i = 0; i < band; ++i)
      {
        if (EDGES[i + 1] * BLOCKS > (int32_t)from && EDGES[i] * BLOCKS < (int32_t)(from + n))
        {
          fills[0] |= masks[i][0];
          fills[1] |= masks[i][channels - 1];
        }
      }
      folds[0] = fillers[0] + from;
      folds[1] = fillers[1] + from;
    }
    if (dual && band == a->intensity)
    {
      dual = 0;
      for (uint32_t i = 0; i < start; ++i)
      {
        fillers[0][i] = 0.5f * (fillers[0][i] + fillers[1][i]);
      }
    }
    if (dual || channels == 1)
    {
      for (uint32_t c = 0; c < channels; ++c)
      {
        masks[band][c] = (uint8_t)code_band(&shape, shapes[c] + start, n, bits / (int32_t)channels, folds[c],
                                            resolutions[band], fillers[c] + start, 1, fills[c]);
      }
    }
    else
    {
      // The angle of a pair also decides how the bits are shared, so the nearest step is not always the best. If
      // another is about as near, it is tried first, and coded again if it was more like the original.
      float *const x = shapes[0] + start, *const y = shapes[1] + start, original[2][MAX_WIDTH];
      memcpy(original[0], x, n * sizeof *x);
      memcpy(original[1], y, n * sizeof *y);
      const float loudness[2] = {amplitudes[0][band], amplitudes[1][band]};
      const float left = loudness[0] * loudness[0], right = loudness[1] * loudness[1], sum = left + right;
      const int32_t steps = band < a->intensity ? angle_steps(band, LEVELS, n, bits) : 1;
      const float across = 2 * dot(x, y, n), sizes = dot(x, x, n) + dot(y, y, n);
      const int32_t exact = steps * angle_between(max_f(sizes + across, 0), max_f(sizes - across, 0));
      const int32_t nearest = steps > 1 ? (exact + 8192) >> 14 : 0, off = exact - nearest * 16384;
      const int32_t other = clamp_i(nearest + (off > 0 ? 1 : -1), 0, steps);
      const coder_t coder_before = *coder;
      const shape_t shape_before = shape;
      float best = -1e30f;
      for (uint32_t attempt = steps > 1 && abs(off) > 3000 ? 0 : 1; attempt < 3; ++attempt)
      {
        *coder = coder_before;
        shape = shape_before;
        memcpy(x, original[0], n * sizeof *x);
        memcpy(y, original[1], n * sizeof *y);
        masks[band][0] = masks[band][1] =
            (uint8_t)code_pair(&shape, x, y, n, bits, folds[0], resolutions[band], fillers[0] + start,
                               fills[0] | fills[1], loudness, attempt == 1 ? nearest : other, steps);
        // The weaker channel counts a bit more than its energy, as it can be heard on its own.
        const float alike =
            (left / sum + 0.2f) * dot(original[0], x, n) + (right / sum + 0.2f) * dot(original[1], y, n);
        if (attempt && alike >= best)
        {
          break;
        }
        best = attempt ? -1e30f : alike;
      }
    }
    balance += a->shape[band] + used;
    rich = bits > (int32_t)n * BIT;
  }
}

// Codes the choices of resolution, and returns the change of each band.
static RARE void put_resolutions(coder_t *c, const resolutions_t *r, uint32_t bands, uint32_t transient, int32_t budget,
                                 int8_t changes[BANDS])
{
  uint32_t rarity = transient ? 2 : 4, last = 0, any = 0;
  uint8_t coded[BANDS];
  const int32_t set_cost = (int32_t)(coder_bits(c) + rarity + 1) <= budget;
  for (uint32_t band = 0; band < bands; ++band)
  {
    if ((int32_t)(coder_bits(c) + rarity) <= budget - set_cost)
    {
      put_flag(c, r->choices[band] ^ last, rarity);
      last = r->choices[band];
      any |= last;
    }
    coded[band] = (uint8_t)last;
    rarity = transient ? 4 : 5;
  }
  uint32_t set = 0;
  if (set_cost && RESOLUTIONS[transient][0][any] != RESOLUTIONS[transient][1][any])
  {
    set = r->set;
    put_flag(c, set, 1);
  }
  for (uint32_t band = 0; band < bands; ++band)
  {
    changes[band] = RESOLUTIONS[transient][set][coded[band]];
  }
}

// Codes the boosts and the tilt, as far as there is space, and changes them to what was coded.
static RARE void put_boosts(coder_t *c, allocation_t *a, int32_t budget)
{
  int32_t left = budget * BIT, rarity = 6;
  for (uint32_t band = 0; band < a->bands; ++band)
  {
    const int32_t wanted = a->boosts[band], step = boost_step(a, band), most = most_share(a, band);
    int32_t boost = 0, cost = rarity;
    while (cost * BIT + (int32_t)coder_eighths(c) < left && boost < most)
    {
      put_flag(c, boost < wanted, (uint32_t)cost);
      if (boost >= wanted)
      {
        break;
      }
      boost += step;
      left -= step;
      cost = 1;
    }
    rarity = boost ? max_i(2, rarity - 1) : rarity;
    a->boosts[band] = boost;
  }
  if ((int32_t)coder_eighths(c) + 6 * BIT <= left)
  {
    put_symbol(c, TRIMS[a->tilt], TRIMS[a->tilt + 1], 128);
  }
  else
  {
    a->tilt = 5;
  }
}

// Takes the new samples, with high frequencies made louder. Returns whether there is nothing but silence.
static uint32_t take_samples(stream_t *s, const float *const *samples)
{
  float loudest = 0;
  for (uint32_t c = 0; c < s->channels; ++c)
  {
    float *signal = s->signal[c], *added = signal + HISTORY + OVERLAP;
    memmove(signal, signal + FRAME, (HISTORY + OVERLAP) * sizeof *signal);
    for (uint32_t i = 0; i < FRAME; ++i)
    {
      // What is not a number or absurdly loud becomes silence.
      const float sample = samples[s->inputs[c]][i], x = fabsf(sample) < 65536 ? 32768 * sample : 0;
      added[i] = x - 0.85000610f * s->last[c];
      s->last[c] = x;
    }
    for (uint32_t i = 0; i < OVERLAP + FRAME; ++i)
    {
      loudest = max_f(loudest, fabsf(signal[HISTORY + i]));
    }
  }
  return loudest == 0;
}

// Returns the size of the frame, which is at least 2: decoders take less than that for a lost packet.
static uint32_t encode_frame(hme_opus *o, stream_t *s, const float *const *samples, uint8_t *out)
{
  const uint32_t channels = s->channels, bands = s->bands;
  uint8_t head[MAX_FRAME_BYTES + 16], tail[MAX_FRAME_BYTES + 16];
  coder_t coder;
  coder_start(&coder, head, tail);
  if (take_samples(s, samples) && !s->pitch.strength)
  {
    put_flag(&coder, 1, 15);
    coder_finish(&coder, out, 2);
    s->seed = coder.range;
    memset(s->filtered, 0, sizeof s->filtered);
    for (uint32_t band = 0; band < BANDS; ++band)
    {
      s->levels[0][band] = s->levels[1][band] = -28;
    }
    return 2;
  }

  float mixed[HISTORY + OVERLAP + FRAME];
  for (uint32_t i = 0; i < HISTORY + OVERLAP + FRAME; ++i)
  {
    mixed[i] = s->signal[0][i] + (channels == 2 ? s->signal[1][i] : 0);
  }
  const pitch_t pitch = find_pitch(mixed);
  float ready[2][OVERLAP + FRAME];
  uint32_t transient = 0;
  for (uint32_t c = 0; c < channels; ++c)
  {
    memcpy(ready[c], s->filtered[c], sizeof s->filtered[c]);
    filter_pitch(o, s->signal[c] + HISTORY + OVERLAP, ready[c] + OVERLAP, s->pitch, pitch);
    memcpy(s->filtered[c], ready[c] + FRAME, sizeof s->filtered[c]);
    transient |= unevenness(ready[c]) > ATTACK;
  }
  s->pitch = pitch;

  const uint32_t blocks = transient ? BLOCKS : 1;
  float shapes[2][CODED], wanted[2][BANDS], amplitudes[2][BANDS];
  for (uint32_t c = 0; c < channels; ++c)
  {
    float spectrum[FRAME];
    transform(o, ready[c], blocks, spectrum);
    for (uint32_t band = 0; band < BANDS; ++band)
    {
      const uint32_t start = EDGES[band] * BLOCKS, n = width_of(band);
      const float *x = spectrum + start, amplitude = sqrtf(1e-20f + dot(x, x, n));
      amplitudes[c][band] = amplitude;
      wanted[c][band] = max_f(-9, log2f(amplitude) - MEANS[band] / 16.0f);
      for (uint32_t i = 0; i < n; ++i)
      {
        shapes[c][start + i] = x[i] / amplitude;
      }
    }
  }
  resolutions_t resolutions;
  choose_resolutions(shapes, channels, bands, blocks, &resolutions);

  // Levels are coded with or without the last frame, whichever needs fewer bits.
  float costs[2], errors[2][BANDS];
  for (uint32_t alone = 0; alone < 2; ++alone)
  {
    float levels[2][BANDS];
    memcpy(levels, s->levels, sizeof levels);
    code_levels(&coder, channels, bands, wanted, levels, errors, alone, MAX_FRAME_BYTES);
    costs[alone] = (float)coder_eighths(&coder) / BIT;
    coder_start(&coder, head, tail);
  }
  const uint32_t alone = costs[1] < costs[0];
  allocation_t a = {.channels = channels, .bands = bands, .tilt = 5, .intensity = bands, .usual = s->shaped};
  const uint32_t size = plan_bits(o, s, shapes, amplitudes, transient, costs[alone] + 20, &a);
  s->dual = a.dual;

  // From here on, everything is in the order of the format, and is only coded if there is space for it.
  const int32_t budget = (int32_t)size * 8;
  put_flag(&coder, 0, 15);
  put_flag(&coder, pitch.strength > 0, 1);
  if (pitch.strength)
  {
    const uint32_t octave = bit_length(pitch.period + 1) - 5;
    put_uniform(&coder, octave, 6);
    put_bits(&coder, pitch.period + 1 - (16u << octave), 4 + octave);
    put_bits(&coder, pitch.strength - 1, 3);
    put_symbol(&coder, 0, 2, 4); // The first of three sets of taps.
  }
  if ((int32_t)coder_bits(&coder) + 3 <= budget)
  {
    put_flag(&coder, transient, 3);
  }
  code_levels(&coder, channels, bands, wanted, s->levels, errors, alone, size);
  int8_t changes[BANDS];
  put_resolutions(&coder, &resolutions, bands, transient, budget, changes);
  if ((int32_t)coder_bits(&coder) + 4 <= budget)
  {
    put_symbol(&coder, 9, 30, 32); // How much pulses are smeared: SMEARING.
  }
  put_boosts(&coder, &a, budget);
  // A decoder can fill short blocks that got nothing, so that a sound does not have holes.
  const int32_t rest = budget * BIT - (int32_t)coder_eighths(&coder) - 1;
  const int32_t filling = transient && rest >= (LEVELS + 2) * BIT ? BIT : 0;
  allocate(&a, rest - filling, &coder);
  s->shaped = a.shaped;
  for (uint32_t band = 0; band < bands; ++band)
  {
    for (uint32_t c = 0; c < channels && a.fine[band]; ++c)
    {
      refine_level(&coder, &s->levels[c][band], &errors[c][band], 0, a.fine[band]);
    }
  }
  code_shapes(o, s, &coder, blocks, &a, changes, budget * BIT - filling, shapes, amplitudes);
  if (filling)
  {
    put_bits(&coder, 1, 1);
  }
  int32_t left = budget - (int32_t)coder_bits(&coder);
  for (uint32_t late = 0; late < 2; ++late)
  {
    for (uint32_t band = 0; band < bands && left >= (int32_t)channels; ++band)
    {
      if (a.fine[band] < MAX_FINE && a.late[band] == late)
      {
        for (uint32_t c = 0; c < channels; ++c, --left)
        {
          refine_level(&coder, &s->levels[c][band], &errors[c][band], a.fine[band], 1);
        }
      }
    }
  }
  s->seed = coder.range;
  coder_finish(&coder, out, size);
  return size;
}

// ---------------------------------------------------------------------------------------
// The public functions, and several streams in a packet.
// ---------------------------------------------------------------------------------------

// Shares the bitrate between the streams, and chooses what of the spectrum they code.
static RARE void prepare_streams(hme_opus *o, uint32_t bitrate)
{
  // The channel for low frequencies is always the last stream. It needs little, and nothing above 4 kHz.
  const uint32_t low = o->channels >= 6 ? o->stream_count - 1 : o->stream_count;
  float weights = 0;
  for (uint32_t i = 0; i < o->stream_count; ++i)
  {
    o->streams[i].channels = i < o->pair_count ? 2 : 1;
    weights += i == low ? 0.2f : (float)o->streams[i].channels;
  }
  for (uint32_t i = 0; i < o->stream_count; ++i)
  {
    static const uint8_t bands[4] = {13, 17, 19, 21};
    stream_t *s = &o->streams[i];
    const float rate = clamp_f((float)bitrate * (i == low ? 0.2f : (float)s->channels) / weights, 6000, 510000);
    const float each = s->channels == 2 ? rate / 1.6f : rate;
    s->bandwidth = i == low || each < 9000 ? 0 : each < 14000 ? 1 : each < 20000 ? 2 : 3;
    s->bands = bands[s->bandwidth];
    s->budget = rate * FRAME / 48000;
  }
}

hme_opus *hme_opus_create(uint32_t channels, uint32_t bitrate)
{
  // The channels of all streams, pairs first, are numbered, and this is the one that each input channel is.
  static const uint8_t mappings[HME_AUDIO_MAX_CHANNELS][HME_AUDIO_MAX_CHANNELS] = {
      {0}, {0, 1}, {0, 2, 1}, {0, 1, 2, 3}, {0, 4, 1, 2, 3}, {0, 4, 1, 2, 3, 5}, {0, 4, 1, 2, 3, 5, 6},
      {0, 6, 1, 2, 3, 4, 5, 7},
  };
  static const uint8_t pairs[HME_AUDIO_MAX_CHANNELS] = {0, 1, 1, 2, 2, 2, 3, 3};
  if (!channels || channels > HME_AUDIO_MAX_CHANNELS)
  {
    return NULL;
  }
  hme_opus *o = calloc(1, sizeof *o);
  if (!o)
  {
    return NULL;
  }
  o->channels = channels;
  o->pair_count = pairs[channels - 1];
  o->stream_count = channels - o->pair_count;
  memcpy(o->mapping, mappings[channels - 1], sizeof o->mapping);
  o->long_mdct = hme_mdct_create(FRAME);
  o->short_mdct = hme_mdct_create(SHORT);
  o->streams = calloc(o->stream_count, sizeof *o->streams);
  if (!o->long_mdct || !o->short_mdct || !o->streams)
  {
    hme_opus_destroy(o);
    return NULL;
  }
  for (uint32_t i = 0; i < OVERLAP; ++i)
  {
    const double rise = hme_sine((i + 0.5) / OVERLAP / 4);
    o->window[i] = (float)hme_sine(rise * rise / 4);
  }
  prepare_pulses(o);
  prepare_masks(o);
  prepare_streams(o, bitrate);
  for (uint32_t i = 0; i < channels; ++i)
  {
    const uint32_t at = o->mapping[i], paired = at < 2 * o->pair_count;
    o->streams[paired ? at / 2 : at - o->pair_count].inputs[paired ? at % 2 : 0] = i;
  }
  return o;
}

void hme_opus_destroy(hme_opus *o)
{
  if (o)
  {
    hme_mdct_destroy(o->long_mdct);
    hme_mdct_destroy(o->short_mdct);
    free(o->streams);
    free(o);
  }
}

uint32_t hme_opus_delay(const hme_opus *o) { return OVERLAP; }

uint32_t hme_opus_config(const hme_opus *o, uint32_t input_rate, uint8_t *out)
{
  // The last three bytes and the mapping are only there for more than two channels.
  const uint8_t head[21] = {
      'O', 'p', 'u', 's', 'H', 'e', 'a', 'd', 1, (uint8_t)o->channels, OVERLAP, 0,
      (uint8_t)input_rate, (uint8_t)(input_rate >> 8), (uint8_t)(input_rate >> 16), (uint8_t)(input_rate >> 24),
      0, 0, o->channels > 2, (uint8_t)o->stream_count, (uint8_t)o->pair_count,
  };
  memcpy(out, head, sizeof head);
  if (o->channels <= 2)
  {
    return 19;
  }
  memcpy(out + sizeof head, o->mapping, o->channels);
  return sizeof head + o->channels;
}

uint32_t hme_opus_max_packet(const hme_opus *o) { return o->stream_count * (3 + MAX_FRAME_BYTES); }

uint32_t hme_opus_encode(hme_opus *o, const float *const *samples, uint8_t *out)
{
  uint32_t size = 0;
  for (uint32_t i = 0; i < o->stream_count; ++i)
  {
    stream_t *s = &o->streams[i];
    uint8_t frame[MAX_FRAME_BYTES];
    const uint32_t bytes = encode_frame(o, s, samples, frame);
    out[size++] = (uint8_t)((16 + 4 * s->bandwidth + 3) << 3 | (s->channels - 1) << 2);
    if (i + 1 < o->stream_count)
    {
      // All but the last have their size in front, in one byte or two.
      const uint32_t first = bytes < 252 ? bytes : 252 + (bytes & 3);
      out[size++] = (uint8_t)first;
      if (bytes >= 252)
      {
        out[size++] = (uint8_t)((bytes - first) >> 2);
      }
    }
    memcpy(out + size, frame, bytes);
    size += bytes;
  }
  return size;
}

#pragma clang attribute pop
