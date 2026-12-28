// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Drives the audio encoder through the public API with hostile samples, rates, bitrates and pieces.
// Whether decoders like the packets is up to test/node/sound.test.mjs.
#define HME_NO_EXPORTS
#include "../hme.h"
#include "../hme_audio.h"

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static uint32_t state;
static uint32_t next(void)
{
  state = state * 1664525u + 1013904223u;
  return state >> 8;
}
static uint32_t below(uint32_t limit) { return next() % limit; }

static const uint8_t SAMPLE_BYTES[HME_SAMPLE_COUNT] = {1, 1, 2, 3, 4, 4, 8, 1, 1};

/** Any bytes are samples of any format, so noise covers numbers that are huge, tiny or not numbers. */
static void paint(uint8_t *out, uint32_t size, uint32_t format, uint32_t kind)
{
  for (uint32_t i = 0; i < size; ++i)
    out[i] = kind == 0 ? (uint8_t)next() : kind == 1 ? 0 : (uint8_t)(i / 64 % 2 * 0x7F);
  if (kind == 3 && format == HME_SAMPLE_F32)
  {
    for (uint32_t i = 0; i < size / 4; ++i)
      ((float *)(void *)out)[i] = i / 9000 % 2 ? 0 : (float)below(1000) / 1000 - 0.5f;
  }
}

/** Encodes a random sound. The same seed gives the same one. Returns a hash of all packets. */
static uint32_t encode(uint32_t seed)
{
  static _Alignas(16) uint8_t data[1 << 16];
  state = seed * 7919 + 1;
  const uint32_t codec = below(2), channels = 1 + below(8);
  const uint32_t rate = below(2) ? 48000 : 1000 + below(below(2) ? 50000 : 400000);
  const uint32_t bitrate = below(4) ? 8000 * channels + below(200000 * channels) : next() * 256;
  hme_audio *audio = hme_audio_create(codec, rate, channels, bitrate);
  check("create", !!audio, seed);
  if (!audio)
    return 0;
  uint32_t hash = 2166136261u;
  double seconds = 0, encoded = 0;
  uint32_t source_rate = 0, source_channels = 0;
  const uint32_t pieces = 1 + below(12);
  for (uint32_t piece = 0; piece <= pieces; ++piece)
  {
    if (piece == pieces)
    {
      check("finish", hme_audio_finish(audio) == HME_OK, seed);
    }
    else
    {
      if (!piece || !below(4))
      {
        source_rate = below(3) ? rate : 1000 + below(200000);
        source_channels = 1 + below(8);
        check("source", hme_audio_source(audio, source_rate, source_channels, below(2) ? next() : 0) == HME_OK, seed);
      }
      const uint32_t format = below(HME_SAMPLE_COUNT);
      // Up to a fifth of a second.
      const uint32_t room = sizeof data / (SAMPLE_BYTES[format] * source_channels), most = source_rate / 5;
      const uint32_t frames = below(below(3) ? (room < most ? room : most) : 5);
      const uint32_t size = frames * SAMPLE_BYTES[format] * source_channels;
      uint8_t *input = malloc(size); // Reading past the end hits the guard zone, which changes nothing, or the fill.
      paint(data, size, format, below(4));
      memcpy(input, data, size);
      check("add", hme_audio_add(audio, input, frames, format, below(2), below(2)) == HME_OK, seed);
      free(input);
      seconds += (double)frames / source_rate;
    }
    for (int32_t size; (size = hme_audio_encode(audio));)
    {
      check("encode", size > 0, seed);
      if (size < 0)
        break;
      const uint8_t *packet = hme_audio_output(audio);
      for (int32_t i = 0; i < size; ++i)
        hash = (hash ^ packet[i]) * 16777619u;
      encoded += (double)hme_audio_duration(audio) / hme_audio_rate(audio);
    }
  }
  if (encoded > 0)
  {
    encoded -= (double)hme_audio_delay(audio) / hme_audio_rate(audio);
    check("duration", fabs(encoded - seconds) < 1.01 / hme_audio_rate(audio), seed); // Rounded up
  }
  else
  {
    check("nothing", seconds == 0, seed);
  }
  hme_audio_destroy(audio);
  check("leak", !live, seed);
  return hash;
}

// Lets each allocation fail in turn. Every call must report it, and nothing may leak.
static void check_exhaustion(uint32_t codec)
{
  static float samples[9000];
  for (size_t k = 1; k <= 60; ++k)
  {
    allocations = 0;
    fail_at = k;
    hme_audio *audio = hme_audio_create(codec, 44100, 2, 128000);
    if (audio)
    {
      int32_t result = hme_audio_source(audio, 22050, 2, 0);
      if (result == HME_OK)
        result = hme_audio_add(audio, (const uint8_t *)samples, 4500, HME_SAMPLE_F32, 0, 0);
      if (result == HME_OK)
        result = hme_audio_finish(audio);
      check("either works or says why", result == HME_OK || result == HME_ERROR_MEMORY, (long long)k);
      check("a failure is not hidden", result != HME_OK || allocations < k, (long long)k);
      hme_audio_destroy(audio);
    }
    check("leak without memory", !live, (long long)k);
  }
  fail_at = 0;
}

static void check_arguments(void)
{
  check("no such codec", !hme_audio_create(2, 48000, 2, 128000), 0);
  check("rate of 0", !hme_audio_create(HME_AUDIO_AAC, 0, 2, 128000), 0);
  check("no channels", !hme_audio_create(HME_AUDIO_OPUS, 48000, 0, 128000), 0);
  check("9 channels", !hme_audio_create(HME_AUDIO_OPUS, 48000, 9, 128000), 0);
  hme_audio *audio = hme_audio_create(HME_AUDIO_AAC, 48000, 2, 128000);
  check("create for arguments", !!audio, 0);
  if (!audio)
    return;
  const uint8_t sample[16] = {0};
  check("add without a source", hme_audio_add(audio, sample, 1, HME_SAMPLE_S16, 0, 0) == HME_ERROR_ARGUMENT, 0);
  check("source with 9 channels", hme_audio_source(audio, 48000, 9, 0) == HME_ERROR_ARGUMENT, 0);
  check("source rate of 0", hme_audio_source(audio, 0, 2, 0) == HME_ERROR_ARGUMENT, 0);
  check("source", hme_audio_source(audio, 48000, 2, 0) == HME_OK, 0);
  check("no such format", hme_audio_add(audio, sample, 1, HME_SAMPLE_COUNT, 0, 0) == HME_ERROR_ARGUMENT, 0);
  check("nothing to encode", hme_audio_encode(audio) == 0, 0);
  check("finish without sound", hme_audio_finish(audio) == HME_OK && hme_audio_encode(audio) == 0, 0);
  check("add after the end", hme_audio_add(audio, sample, 1, HME_SAMPLE_S16, 0, 0) == HME_ERROR_ARGUMENT, 0);
  hme_audio_destroy(audio);
  hme_audio_destroy(NULL);
}

/** Arguments: which part of the seeds, out of how many. The sanitizers are slow, so their parts run side by side. */
int main(int count, char **arguments)
{
  const uint32_t part = count > 2 ? (uint32_t)atoi(arguments[1]) : 0, parts = count > 2 ? (uint32_t)atoi(arguments[2]) : 1;
  check_arguments();
  for (uint32_t seed = part; seed < 300; seed += parts)
  {
    heap_fill = 0;
    const uint32_t expected = encode(seed);
    heap_fill = 0xFF;
    check("depends on uninitialized memory", encode(seed) == expected, seed);
  }
  check_exhaustion(HME_AUDIO_AAC);
  check_exhaustion(HME_AUDIO_OPUS);
  printf(failures ? "%d audio failures\n" : "audio passed\n", failures);
  return !!failures;
}
