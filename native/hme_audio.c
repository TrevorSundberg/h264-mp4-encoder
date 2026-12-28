// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Raw audio in, packets of AAC or Opus out. Samples of any format become floats, are mixed to the
// channels of the track, resampled to a rate that the codec has, and queued until they fill a
// packet. The codecs are in hme_aac.c and hme_opus.c.
#include "hme.h"
#include "hme_audio.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

// Every user downloads this, and it is fast enough without unrolled loops and copies of functions.
#pragma clang attribute push(__attribute__((minsize)), apply_to = function)

// Samples per channel that go through all steps at once.
#define BLOCK 1024
// The resampler weighs this many samples of the lower rate. That keeps everything up to 89% of what
// the lower rate can hold (19.6 kHz at 44.1 kHz), and lowers all from 103% on by 100 dB. What is in
// between comes back above the 89%, where it is hard to hear, and is weak as well.
#define TAPS 96
#define TRANSITION 0.068
#define KAISER_BETA 10.06
// Positions between two samples for which there are weights. Others are interpolated. Fewer are
// enough when many samples are weighed, as the weights then change slowly from one to the next.
#define MAX_PHASES 1024
// Louder samples, which are 24 dB above full scale, are certainly a mistake.
#define LOUDEST 16.0f

struct hme_audio
{
  uint32_t codec, rate, channels, frame, delay;
  hme_aac *aac;
  hme_opus *opus;
  uint8_t *packet;
  uint8_t config[32];
  uint32_t config_size;

  // The source, which may change on the way.
  uint32_t source_rate, source_channels;
  float mix[HME_AUDIO_MAX_CHANNELS][HME_AUDIO_MAX_CHANNELS]; // [of the track][of the source]
  uint32_t step_in, step_out; // source_rate / rate as a reduced fraction. Equal without resampling.
  uint32_t taps, phases;
  float *weights;             // phases + 1 rows of taps
  float *history;             // For each channel, taps + BLOCK samples, of which `held` are used.
  uint32_t held, whole, part; // The next output is at history[whole + part / step_out].
  uint64_t taken, given;      // Samples since the rate changed.
  double ahead;               // By how much of a sample the output is longer than all sources before that.

  float *queue; // For each channel, `capacity` samples. Packets are made of [head, tail).
  uint32_t capacity, head, tail;
  uint64_t total;    // Samples that were ever queued, without the silence at the end.
  uint64_t encoded;  // The same for those that are in packets.
  uint32_t duration; // Samples in the last packet that count.
  uint32_t finished;
};

// ---------------------------------------------------------------------------------------
// Channels
// ---------------------------------------------------------------------------------------
// The numbers of the bits that stand for them in the channel mask of a WAV file.
typedef enum
{
  LEFT = 0,
  RIGHT = 1,
  CENTER = 2,
  BASS = 3,
  BACK_LEFT = 4,
  BACK_RIGHT = 5,
  BACK = 8,
  SIDE_LEFT = 9,
  SIDE_RIGHT = 10,
  MONO,
} speaker;

enum
{
  KNOWN_SPEAKERS = 0x73F,
};
// The masks of sources that have none, as in WAV files, Web Audio and WebCodecs.
static const uint16_t USUAL_SPEAKERS[HME_AUDIO_MAX_CHANNELS] = {0x4, 0x3, 0x7, 0x33, 0x37, 0x3F, 0x70F, 0x63F};
// AAC has no layout for the 4 and 7 channels above, so those get one more channel.
static const uint8_t AAC_LAYOUTS[HME_AUDIO_MAX_CHANNELS][HME_AUDIO_MAX_CHANNELS] = {
    {MONO},
    {LEFT, RIGHT},
    {CENTER, LEFT, RIGHT},
    {0},
    {CENTER, LEFT, RIGHT, SIDE_LEFT, SIDE_RIGHT},
    {CENTER, LEFT, RIGHT, SIDE_LEFT, SIDE_RIGHT, BASS},
    {0},
    {CENTER, LEFT, RIGHT, SIDE_LEFT, SIDE_RIGHT, BACK_LEFT, BACK_RIGHT, BASS},
};
static const uint8_t OPUS_LAYOUTS[HME_AUDIO_MAX_CHANNELS][HME_AUDIO_MAX_CHANNELS] = {
    {MONO},
    {LEFT, RIGHT},
    {LEFT, CENTER, RIGHT},
    {LEFT, RIGHT, SIDE_LEFT, SIDE_RIGHT},
    {LEFT, CENTER, RIGHT, SIDE_LEFT, SIDE_RIGHT},
    {LEFT, CENTER, RIGHT, SIDE_LEFT, SIDE_RIGHT, BASS},
    {LEFT, CENTER, RIGHT, SIDE_LEFT, SIDE_RIGHT, BACK, BASS},
    {LEFT, CENTER, RIGHT, SIDE_LEFT, SIDE_RIGHT, BACK_LEFT, BACK_RIGHT, BASS},
};

/** Adds one speaker of the source to the track, by way of its neighbors if the track lacks it. */
static void route(hme_audio *a, const uint8_t *layout, uint32_t from, speaker wanted, float gain)
{
  const float half_power = 0.70710678f;
  for (uint32_t i = 0; i < a->channels; ++i)
  {
    if (layout[i] == wanted)
    {
      a->mix[i][from] += gain;
      return;
    }
  }
  switch (wanted)
  {
  case MONO:
    if (a->channels > 2 && a->channels != 4)
    {
      route(a, layout, from, CENTER, gain);
      break;
    }
    route(a, layout, from, LEFT, gain);
    route(a, layout, from, RIGHT, gain);
    break;
  case LEFT:
  case RIGHT:
    route(a, layout, from, MONO, gain * 0.5f);
    break;
  case CENTER:
    route(a, layout, from, LEFT, gain * half_power);
    route(a, layout, from, RIGHT, gain * half_power);
    break;
  case SIDE_LEFT:
    route(a, layout, from, LEFT, gain * half_power);
    break;
  case SIDE_RIGHT:
    route(a, layout, from, RIGHT, gain * half_power);
    break;
  case BACK_LEFT:
    route(a, layout, from, SIDE_LEFT, gain);
    break;
  case BACK_RIGHT:
    route(a, layout, from, SIDE_RIGHT, gain);
    break;
  case BACK:
    route(a, layout, from, BACK_LEFT, gain * half_power);
    route(a, layout, from, BACK_RIGHT, gain * half_power);
    break;
  case BASS:
    break; // Small speakers cannot play it anyway, and it would only make the rest quieter.
  }
}

// ---------------------------------------------------------------------------------------
// Samples
// ---------------------------------------------------------------------------------------
static const uint8_t SAMPLE_BYTES[HME_SAMPLE_COUNT] = {1, 1, 2, 3, 4, 4, 8, 1, 1};

/** One byte of telephony (ITU-T G.711): a sign, a power of two, and 4 bits between that and the next. */
static float expand(uint8_t byte, int is_a_law)
{
  const uint32_t code = byte ^ (is_a_law ? 0x55 : 0xFF);
  const uint32_t power = code >> 4 & 7, step = (code & 15) * 2 + 1;
  const int32_t size = is_a_law ? (int32_t)(power ? (step + 32) << (power - 1) : step) * 8
                                : (int32_t)(((step + 32) << power) - 33) * 4;
  return (float)(byte >> 7 ? size : -size) / 32768.0f; // Positive values have a 1 in both.
}

/** A number that no later step can overflow with. */
static float tame(float value)
{
  value = value == value ? value : 0; // Not a number
  value = value < LOUDEST ? value : LOUDEST;
  return value > -LOUDEST ? value : -LOUDEST;
}

/** Reads one channel. `stride` is in bytes. */
static void load(const uint8_t *data, uint32_t format, uint32_t big_endian, size_t stride, uint32_t count, float *restrict out)
{
  const uint32_t bytes = SAMPLE_BYTES[format];
  if (format == HME_SAMPLE_F32 && !big_endian) // What browsers have, so it is worth a faster way
  {
    for (uint32_t i = 0; i < count; ++i, data += stride)
    {
      float value;
      memcpy(&value, data, sizeof value);
      out[i] = tame(value);
    }
    return;
  }
  for (uint32_t i = 0; i < count; ++i, data += stride)
  {
    uint64_t bits = 0; // All types begin at the highest bit.
    for (uint32_t b = 0; b < bytes; ++b)
      bits |= (uint64_t)data[big_endian ? b : bytes - 1 - b] << (56 - 8 * b);
    const uint32_t high = (uint32_t)(bits >> 32);
    float value;
    double wide;
    switch (format)
    {
    case HME_SAMPLE_F32:
      memcpy(&value, &high, sizeof value);
      break;
    case HME_SAMPLE_F64:
      memcpy(&wide, &bits, sizeof wide);
      value = (float)wide;
      break;
    case HME_SAMPLE_A_LAW:
    case HME_SAMPLE_U_LAW:
      value = expand(data[0], format == HME_SAMPLE_A_LAW);
      break;
    default:
      value = (float)(int32_t)(format == HME_SAMPLE_U8 ? high ^ 1u << 31 : high) / 2147483648.0f;
    }
    out[i] = tame(value);
  }
}

// ---------------------------------------------------------------------------------------
// The queue in front of the codec
// ---------------------------------------------------------------------------------------
/** Room for `count` more samples in each channel. Zero if memory ran out. */
static int reserve(hme_audio *a, uint32_t count)
{
  if (a->tail + count <= a->capacity)
    return 1;
  const uint32_t used = a->tail - a->head;
  if (used + count > a->capacity)
  {
    const uint32_t capacity = (used + count) * 2;
    float *queue = malloc((size_t)capacity * a->channels * sizeof *queue);
    if (!queue)
      return 0;
    for (uint32_t c = 0; c < a->channels && used; ++c)
      memcpy(queue + c * capacity, a->queue + c * a->capacity + a->head, used * sizeof *queue);
    free(a->queue);
    a->queue = queue;
    a->capacity = capacity;
  }
  else
  {
    for (uint32_t c = 0; c < a->channels; ++c)
      memmove(a->queue + c * a->capacity, a->queue + c * a->capacity + a->head, used * sizeof *a->queue);
  }
  a->head = 0;
  a->tail = used;
  return 1;
}

static uint32_t greatest_common_divisor(uint32_t a, uint32_t b)
{
  while (b)
  {
    const uint32_t rest = a % b;
    a = b;
    b = rest;
  }
  return a;
}

// ---------------------------------------------------------------------------------------
// Resampling: every output is a weighted sum of the samples around it. The weights are those of an
// ideal low-pass filter (a sinc), faded out by a Kaiser window.
// ---------------------------------------------------------------------------------------
/** The modified Bessel function of order 0. */
static double bessel(double x)
{
  double sum = 1, term = 1;
  for (int k = 1; term > sum * 1e-12; ++k)
  {
    term *= x / (2 * k) * (x / (2 * k));
    sum += term;
  }
  return sum;
}

static int create_weights(hme_audio *a)
{
  const double shrink = a->step_in > a->step_out ? (double)a->step_out / a->step_in : 1;
  a->taps = ((uint32_t)(TAPS / shrink) + 7) & ~7u;
  const uint32_t most = (uint32_t)(MAX_PHASES * shrink) + 1;
  a->phases = a->step_out < most ? a->step_out : most;
  a->weights = malloc((size_t)(a->phases + 1) * a->taps * sizeof *a->weights);
  a->history = calloc((size_t)(a->taps + BLOCK) * a->channels, sizeof *a->history);
  if (!a->weights || !a->history)
    return 0;
  const double turns = 0.5 * (1 - 0.6 * TRANSITION) * shrink, middle = a->taps / 2 - 1.0;
  const double window = 1 / bessel(KAISER_BETA);
  for (uint32_t p = 0; p <= a->phases; ++p)
  {
    float *row = a->weights + (size_t)p * a->taps;
    double sum = 0;
    for (uint32_t k = 0; k < a->taps; ++k)
    {
      const double x = k - middle - (double)p / a->phases;
      const double place = 2 * x / a->taps;
      const double inside = 1 - place * place;
      const double sinc = x == 0 ? 1 : hme_sine(turns * x) / (2 * M_PI * turns * x);
      row[k] = (float)(sinc * window * (inside > 0 ? bessel(KAISER_BETA * sqrt(inside)) : 1));
      sum += row[k];
    }
    for (uint32_t k = 0; k < a->taps; ++k)
      row[k] = (float)(row[k] / sum); // All rows let a constant pass as it is.
  }
  a->held = a->taps / 2 - 1; // Silence before the first sample.
  a->whole = a->part = 0;
  return 1;
}

static float dot(const float *a, const float *b, uint32_t count)
{
#ifdef __wasm_simd128__
  v128_t x = wasm_f32x4_splat(0), y = x;
  for (uint32_t i = 0; i < count; i += 8)
  {
    x = wasm_f32x4_add(x, wasm_f32x4_mul(wasm_v128_load(a + i), wasm_v128_load(b + i)));
    y = wasm_f32x4_add(y, wasm_f32x4_mul(wasm_v128_load(a + i + 4), wasm_v128_load(b + i + 4)));
  }
  x = wasm_f32x4_add(x, y);
  return wasm_f32x4_extract_lane(x, 0) + wasm_f32x4_extract_lane(x, 1) + wasm_f32x4_extract_lane(x, 2) + wasm_f32x4_extract_lane(x, 3);
#else
  float sum = 0;
  for (uint32_t i = 0; i < count; ++i)
    sum += a[i] * b[i];
  return sum;
#endif
}

/** Queues all outputs that the history suffices for, but not more than `most`. */
static int resample(hme_audio *a, uint64_t most)
{
  const uint32_t span = a->taps + BLOCK;
  const uint64_t possible = a->held < a->taps ? 0 : ((uint64_t)(a->held - a->taps + 1 - a->whole) * a->step_out - a->part + a->step_in - 1) / a->step_in;
  const uint32_t count = (uint32_t)(a->held < a->taps + a->whole ? 0 : possible < most ? possible : most);
  if (!reserve(a, count))
    return 0;
  uint32_t whole = a->whole, part = a->part;
  for (uint32_t i = 0; i < count; ++i)
  {
    const float exact = a->phases == a->step_out ? (float)part : (float)part * a->phases / a->step_out;
    const uint32_t phase = (uint32_t)exact < a->phases ? (uint32_t)exact : a->phases - 1;
    const float between = exact - (float)phase;
    const float *row = a->weights + (size_t)phase * a->taps;
    for (uint32_t c = 0; c < a->channels; ++c)
    {
      const float *samples = a->history + c * span + whole;
      const float value = dot(samples, row, a->taps);
      a->queue[c * a->capacity + a->tail + i] = between > 0 ? value + between * (dot(samples, row + a->taps, a->taps) - value) : value;
    }
    part += a->step_in;
    whole += part / a->step_out;
    part %= a->step_out;
  }
  a->tail += count;
  a->total += count;
  a->given += count;
  // What the next output does not need makes room for the next block.
  const uint32_t unused = whole < a->held ? whole : a->held;
  for (uint32_t c = 0; c < a->channels; ++c)
    memmove(a->history + c * span, a->history + c * span + unused, (a->held - unused) * sizeof *a->history);
  a->held -= unused;
  a->whole = whole - unused;
  a->part = part;
  return 1;
}

/** Brings out what the resampler still holds back, and lets go of it. */
static int32_t end_source(hme_audio *a)
{
  int fine = 1;
  if (a->weights)
  {
    // Rounded up, but only once for all sources, or many short ones would delay what follows.
    const double exact = (double)a->taken * a->step_out / a->step_in - a->ahead;
    const uint64_t wanted = exact > 0 ? (uint64_t)ceil(exact - 1e-6) : 0;
    a->ahead = (double)wanted - exact;
    while (fine && a->given < wanted)
    {
      const uint32_t span = a->taps + BLOCK, room = span - a->held;
      for (uint32_t c = 0; c < a->channels; ++c)
        memset(a->history + c * span + a->held, 0, room * sizeof *a->history);
      a->held = span;
      fine = resample(a, wanted - a->given);
    }
  }
  free(a->weights);
  free(a->history);
  a->weights = a->history = NULL;
  a->source_rate = 0;
  a->taken = a->given = 0;
  return fine ? HME_OK : HME_ERROR_MEMORY;
}

int32_t hme_audio_source(hme_audio *a, uint32_t rate, uint32_t channels, uint32_t speakers)
{
  if (rate < 1000 || rate > 1000000 || !channels || channels > HME_AUDIO_MAX_CHANNELS || a->finished)
    return HME_ERROR_ARGUMENT;
  if (rate != a->source_rate)
  {
    const int32_t result = end_source(a);
    if (result < 0)
      return result;
    const uint32_t divisor = greatest_common_divisor(rate, a->rate);
    a->step_in = rate / divisor;
    a->step_out = a->rate / divisor;
    if (a->step_in != a->step_out && !create_weights(a))
    {
      end_source(a);
      return HME_ERROR_MEMORY;
    }
    a->source_rate = rate;
  }

  // What the resampler holds is mixed already, so other channels leave no gap.
  a->source_channels = channels;
  if (speakers & ~(uint32_t)KNOWN_SPEAKERS || (uint32_t)__builtin_popcount(speakers) != channels)
    speakers = USUAL_SPEAKERS[channels - 1];
  memset(a->mix, 0, sizeof a->mix);
  const uint8_t *layout = (a->codec == HME_AUDIO_AAC ? AAC_LAYOUTS : OPUS_LAYOUTS)[a->channels - 1];
  for (uint32_t c = 0, rest = speakers; c < channels; ++c, rest &= rest - 1)
  {
    uint32_t wanted = (uint32_t)__builtin_ctz(rest);
    if ((wanted == BACK_LEFT || wanted == BACK_RIGHT) && !(speakers >> SIDE_LEFT))
      wanted += SIDE_LEFT - BACK_LEFT; // The only two behind the listener are the sides of 5.1.
    route(a, layout, c, channels == 1 ? MONO : (speaker)wanted, 1);
  }
  return HME_OK;
}

int32_t hme_audio_add(hme_audio *a, const uint8_t *data, uint32_t frames, uint32_t format, uint32_t planar, uint32_t big_endian)
{
  if (format >= HME_SAMPLE_COUNT || !a->source_rate || a->finished)
    return HME_ERROR_ARGUMENT;
  const size_t bytes = SAMPLE_BYTES[format];
  const size_t stride = planar ? bytes : bytes * a->source_channels, next = planar ? bytes * frames : bytes;
  float loaded[BLOCK];
  for (uint32_t at = 0; at < frames;)
  {
    uint32_t count = frames - at < BLOCK ? frames - at : BLOCK;
    float *out;
    uint32_t span;
    if (a->weights)
    {
      span = a->taps + BLOCK;
      out = a->history + a->held;
      count = count < span - a->held ? count : span - a->held;
    }
    else
    {
      if (!reserve(a, count))
        return HME_ERROR_MEMORY;
      span = a->capacity;
      out = a->queue + a->tail;
    }
    for (uint32_t c = 0; c < a->channels; ++c)
      memset(out + c * span, 0, count * sizeof *out);
    for (uint32_t from = 0; from < a->source_channels; ++from)
    {
      load(data + from * next + at * stride, format, big_endian, stride, count, loaded);
      for (uint32_t c = 0; c < a->channels; ++c)
      {
        const float gain = a->mix[c][from];
        float *restrict sum = out + c * span;
        for (uint32_t i = 0; i < count && gain; ++i)
          sum[i] += loaded[i] * gain;
      }
    }
    at += count;
    a->taken += count;
    if (a->weights)
    {
      a->held += count;
      if (!resample(a, UINT64_MAX))
        return HME_ERROR_MEMORY;
    }
    else
    {
      a->tail += count;
      a->total += count;
    }
  }
  return HME_OK;
}

int32_t hme_audio_finish(hme_audio *a)
{
  const int32_t result = a->finished ? HME_OK : end_source(a);
  a->finished = 1;
  return result;
}

// ---------------------------------------------------------------------------------------
// Packets
// ---------------------------------------------------------------------------------------
static const uint32_t AAC_RATES[] = {48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000};

hme_audio *hme_audio_create(uint32_t codec, uint32_t rate, uint32_t channels, uint32_t bitrate)
{
  if (codec > HME_AUDIO_OPUS || rate < 1000 || rate > 1000000 || !channels || channels > HME_AUDIO_MAX_CHANNELS)
    return NULL;
  hme_audio *a = calloc(1, sizeof *a);
  if (!a)
    return NULL;
  a->codec = codec;
  a->channels = channels;
  if (codec == HME_AUDIO_AAC)
  {
    if (channels == 4 || channels == 7)
      ++a->channels;
    // The lowest rate that keeps everything. Above 48 kHz, that would be spent on what nobody hears.
    a->rate = rate > 48000 && rate % 11025 == 0 ? 44100 : AAC_RATES[0];
    for (uint32_t i = 0; i < sizeof AAC_RATES / sizeof *AAC_RATES; ++i)
      a->rate = AAC_RATES[i] >= rate ? AAC_RATES[i] : a->rate;
    a->frame = HME_AAC_FRAME;
    a->aac = hme_aac_create(a->rate, a->channels, bitrate);
    if (a->aac)
    {
      a->delay = hme_aac_delay(a->aac);
      a->config_size = hme_aac_config(a->aac, a->config);
      a->packet = malloc(hme_aac_max_packet(a->aac));
    }
  }
  else
  {
    a->rate = 48000;
    a->frame = HME_OPUS_FRAME;
    a->opus = hme_opus_create(channels, bitrate);
    if (a->opus)
    {
      a->delay = hme_opus_delay(a->opus);
      a->config_size = hme_opus_config(a->opus, rate, a->config);
      a->packet = malloc(hme_opus_max_packet(a->opus));
    }
  }
  if (!a->packet)
  {
    hme_audio_destroy(a);
    return NULL;
  }
  return a;
}

void hme_audio_destroy(hme_audio *a)
{
  if (!a)
    return;
  hme_aac_destroy(a->aac);
  hme_opus_destroy(a->opus);
  free(a->packet);
  free(a->weights);
  free(a->history);
  free(a->queue);
  free(a);
}

int32_t hme_audio_encode(hme_audio *a)
{
  uint32_t waiting = a->tail - a->head;
  if (waiting < a->frame)
  {
    // The codec is late, so the last samples come out only after some silence.
    if (!a->finished || !a->total || a->encoded >= a->total + a->delay)
      return 0;
    if (!reserve(a, a->frame - waiting))
      return HME_ERROR_MEMORY;
    for (uint32_t c = 0; c < a->channels; ++c)
      memset(a->queue + c * a->capacity + a->tail, 0, (a->frame - waiting) * sizeof *a->queue);
    a->tail += a->frame - waiting;
  }
  const float *samples[HME_AUDIO_MAX_CHANNELS];
  for (uint32_t c = 0; c < a->channels; ++c)
    samples[c] = a->queue + c * a->capacity + a->head;
  a->head += a->frame;
  const uint64_t left = a->total + a->delay - a->encoded;
  a->duration = a->finished && left < a->frame ? (uint32_t)left : a->frame;
  a->encoded += a->frame;
  return (int32_t)(a->aac ? hme_aac_encode(a->aac, samples, a->packet) : hme_opus_encode(a->opus, samples, a->packet));
}

const uint8_t *hme_audio_output(const hme_audio *a) { return a->packet; }
uint32_t hme_audio_duration(const hme_audio *a) { return a->duration; }
const uint8_t *hme_audio_config(const hme_audio *a) { return a->config; }
uint32_t hme_audio_config_size(const hme_audio *a) { return a->config_size; }
uint32_t hme_audio_rate(const hme_audio *a) { return a->rate; }
uint32_t hme_audio_channels(const hme_audio *a) { return a->channels; }
uint32_t hme_audio_delay(const hme_audio *a) { return a->delay; }

#pragma clang attribute pop
