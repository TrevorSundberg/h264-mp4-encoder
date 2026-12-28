// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Runs many encoders at the same time, which must give what each of them gives alone. In WebAssembly,
// every encoder has a memory of its own. With the thread sanitizer, this shows that nothing depends on
// that: whatever changes belongs to one encoder. Only for native compilers, see scripts/sanitize.sh.
#define HME_NO_EXPORTS
#include "../hme.h"

#include <pthread.h>
#include <stdio.h>
#include <string.h>

enum
{
  THREADS = 8,
  JOBS = 44, // Every speed with both audio codecs, twice
  WIDTH = 97,
  HEIGHT = 63,
};

static uint32_t hash_bytes(uint32_t hash, const uint8_t *data, int32_t size)
{
  for (int32_t i = 0; i < size; ++i)
    hash = (hash ^ data[i]) * 16777619u;
  return hash;
}

/** Encodes a short video with sound. Returns a hash of all that comes out. */
static uint32_t encode(uint32_t job)
{
  const uint32_t format = job % HME_FORMAT_COUNT, codec = job & 1;
  hme_encoder *video = hme_encoder_create(WIDTH, HEIGHT, 3, job % 3 == 0, HME_MATRIX_BT709, 30, 0);
  hme_audio *audio = hme_audio_create(codec, 44100, 2, 128000);
  hme_muxer *muxer = hme_muxer_create();
  if (!video || !audio || !muxer || hme_audio_source(audio, 22050 + job % 2 * 22050, 2, 0) != HME_OK)
    return 0;
  uint32_t hash = 2166136261u;
  hme_encoder_rate(video, job % 11, 20 + job % 20, job % 4 ? 0 : 300, 30, 0);
  hme_muxer_audio(muxer, codec, hme_audio_rate(audio), hme_audio_channels(audio), hme_audio_delay(audio), hme_audio_config(audio), hme_audio_config_size(audio));
  for (uint32_t frame = 0; frame < 6; ++frame)
  {
    uint8_t *pixels = hme_encoder_input(video, format);
    if (!pixels)
      return 0;
    const uint32_t bytes = WIDTH * HEIGHT * (hme_pixel_bytes(format) ? hme_pixel_bytes(format) : 1);
    memset(pixels, 128, hme_encoder_input_size(video, format));
    for (uint32_t i = 0; i < bytes; ++i)
      pixels[i] = (uint8_t)(i * 3 + i / WIDTH * 5 + frame * (7 + job));
    const int32_t size = hme_encoder_encode(video, format);
    hash = hash_bytes(hash, hme_encoder_output(video), size);
    if (!frame)
      hme_muxer_video(muxer, WIDTH, HEIGHT, HME_MATRIX_BT709, hme_encoder_sps(video), hme_encoder_sps_size(video), hme_encoder_pps(video), hme_encoder_pps_size(video));
    hme_muxer_sample(muxer, HME_TRACK_VIDEO, (uint32_t)size, 1 / 30.0, hme_encoder_is_key(video));

    int16_t samples[2 * 1470];
    for (uint32_t i = 0; i < 2 * 1470; ++i)
      samples[i] = (int16_t)((i * (37 + job) + frame * 2940) * 211 % 20000 - 10000);
    if (hme_audio_add(audio, (const uint8_t *)samples, 1470, HME_SAMPLE_S16, 0, 0) != HME_OK || (frame == 5 && hme_audio_finish(audio) != HME_OK))
      return 0;
    for (int32_t packet; (packet = hme_audio_encode(audio)) > 0;)
    {
      hash = hash_bytes(hash, hme_audio_output(audio), packet);
      hme_muxer_sample(muxer, HME_TRACK_AUDIO, (uint32_t)packet, (double)hme_audio_duration(audio) / hme_audio_rate(audio), 1);
    }
  }
  const int32_t header = hme_muxer_faststart(muxer);
  hash = hash_bytes(hash, hme_muxer_output(muxer), header);
  hme_encoder_destroy(video);
  hme_audio_destroy(audio);
  hme_muxer_destroy(muxer);
  return hash;
}

static uint32_t together[JOBS];

static void *run(void *argument)
{
  const uint32_t thread = (uint32_t)(uintptr_t)argument;
  for (uint32_t job = thread; job < JOBS; job += THREADS)
    together[job] = encode(job);
  return NULL;
}

int main(void)
{
  // First, so that anything that is only prepared once is prepared by several at a time.
  pthread_t threads[THREADS];
  int failures = 0;
  for (uint32_t i = 0; i < THREADS; ++i)
    failures += !!pthread_create(&threads[i], NULL, run, (void *)(uintptr_t)i);
  for (uint32_t i = 0; i < THREADS && !failures; ++i)
    pthread_join(threads[i], NULL);
  for (uint32_t job = 0; job < JOBS && !failures; ++job)
    failures += !together[job] || together[job] != encode(job);
  printf(failures ? "%d thread failures\n" : "threads passed\n", failures);
  return !!failures;
}
