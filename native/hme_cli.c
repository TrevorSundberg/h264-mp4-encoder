// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// A WASI command around the same code as the npm package, for wasmtime, wasmer, Node's WASI,
// and so on. It doubles as the profiling harness: only the encoder is timed, never the I/O.
#include "hme.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static double now(void)
{
  struct timespec time;
  clock_gettime(CLOCK_MONOTONIC, &time);
  return (double)time.tv_sec + (double)time.tv_nsec * 1e-9;
}

static int fail(const char *message)
{
  fprintf(stderr, "error: %s\n", message);
  return 1;
}

static int usage(void)
{
  fprintf(stderr,
          "usage: h264-mp4-encoder --width W --height H [options] input.raw [output.mp4]\n"
          "  --format rgba|bgra|i420|nv12  pixel layout of the input (i420)\n"
          "  --fps N        frame rate (30)\n"
          "  --speed N      0 best quality .. 10 fastest (0)\n"
          "  --qp N         constant quantizer 10..51 (33)\n"
          "  --kbps N       target bitrate, overrides --qp\n"
          "  --gop N        key frame period, 0 for only the first (20)\n"
          "  --denoise      temporal noise suppression\n"
          "  --bt601        use the BT.601 matrix instead of BT.709\n"
          "  --fragmented   write a fragmented MP4\n"
          "  --frames N     stop after N frames\n"
          "  --loop N       encode the input N times\n");
  return 2;
}

static int put(FILE *file, const void *data, size_t size)
{
  return !file || fwrite(data, 1, size, file) == size;
}

int main(int argc, char **argv)
{
  uint32_t width = 0, height = 0, speed = 0, qp = 33, kbps = 0, gop = 20, frames = 0, loops = 1;
  uint32_t denoise = 0, matrix = HME_MATRIX_BT709, format = HME_FORMAT_I420, fragmented = 0;
  double fps = 30;
  const char *paths[2] = {0};
  int path_count = 0;

  static const char *const formats[] = {"rgba", "bgra", "i420", "nv12"};
  const struct
  {
    const char *name;
    uint32_t *value;
  } numbers[] = {{"--width", &width}, {"--height", &height}, {"--speed", &speed}, {"--qp", &qp}, {"--kbps", &kbps}, {"--gop", &gop}, {"--frames", &frames}, {"--loop", &loops}};

  for (int i = 1; i < argc; ++i)
  {
    const char *arg = argv[i];
    const char *next = i + 1 < argc ? argv[i + 1] : NULL;
    int known = 0;
    for (size_t n = 0; n < sizeof(numbers) / sizeof(*numbers); ++n)
    {
      if (!strcmp(arg, numbers[n].name))
      {
        if (!next)
        {
          return usage();
        }
        *numbers[n].value = (uint32_t)strtoul(next, NULL, 10);
        ++i;
        known = 1;
      }
    }
    if (known)
    {
      continue;
    }
    if (!strcmp(arg, "--fps") && next)
    {
      fps = strtod(next, NULL);
      ++i;
    }
    else if (!strcmp(arg, "--format") && next)
    {
      for (format = 0; format < HME_FORMAT_COUNT && strcmp(next, formats[format]); ++format)
      {
      }
      ++i;
    }
    else if (!strcmp(arg, "--denoise"))
    {
      denoise = 1;
    }
    else if (!strcmp(arg, "--bt601"))
    {
      matrix = HME_MATRIX_BT601;
    }
    else if (!strcmp(arg, "--fragmented"))
    {
      fragmented = 1;
    }
    else if (arg[0] != '-' && path_count < 2)
    {
      paths[path_count++] = arg;
    }
    else
    {
      return usage();
    }
  }
  if (!path_count || format == HME_FORMAT_COUNT)
  {
    return usage();
  }

  hme_encoder *encoder = hme_encoder_create(width, height, gop, denoise, matrix, fps, kbps);
  hme_muxer *muxer = hme_muxer_create();
  if (!encoder || !muxer)
  {
    return fail("unsupported size (both sides must be even and at most 8176), or out of memory");
  }
  hme_encoder_rate(encoder, speed, qp, kbps, fps, 0);
  uint8_t *input = hme_encoder_input(encoder, format);
  const size_t input_size = hme_encoder_input_size(encoder, format);
  FILE *in = fopen(paths[0], "rb");
  FILE *out = paths[1] ? fopen(paths[1], "wb") : NULL;
  if (!input || !in || (paths[1] && !out))
  {
    return fail("cannot open the files");
  }

  // Fragments are buffered until their size is known.
  uint8_t *pending = NULL;
  size_t pending_size = 0, pending_capacity = 0;

  uint32_t count = 0;
  uint64_t bytes = 0;
  double encoding = 0, slowest = 0;
  if (!fragmented)
  {
    const int32_t size = hme_muxer_begin(muxer);
    if (size < 0 || !put(out, hme_muxer_output(muxer), (size_t)size))
    {
      return fail("write");
    }
  }

  for (;;)
  {
    const int have_frame = (!frames || count < frames) && loops && fread(input, 1, input_size, in) == input_size;
    if (!have_frame && loops > 1 && (!frames || count < frames) && count)
    {
      --loops;
      rewind(in);
      continue;
    }

    int32_t size = 0;
    if (have_frame)
    {
      const double start = now();
      size = hme_encoder_encode(encoder, format);
      const double elapsed = now() - start;
      if (size < 0)
      {
        return fail("encode");
      }
      encoding += elapsed;
      slowest = elapsed > slowest ? elapsed : slowest;
      if (!count)
      {
        hme_muxer_video(muxer, width, height, matrix, hme_encoder_sps(encoder), hme_encoder_sps_size(encoder),
                        hme_encoder_pps(encoder), hme_encoder_pps_size(encoder));
        if (fragmented)
        {
          const int32_t header = hme_muxer_init_segment(muxer);
          if (header < 0 || !put(out, hme_muxer_output(muxer), (size_t)header))
          {
            return fail("write");
          }
        }
      }
    }

    if (fragmented && pending_size && (!have_frame || hme_encoder_is_key(encoder)))
    {
      const int32_t header = hme_muxer_fragment(muxer);
      if (header < 0 || !put(out, hme_muxer_output(muxer), (size_t)header) || !put(out, pending, pending_size))
      {
        return fail("write");
      }
      pending_size = 0;
    }
    if (!have_frame)
    {
      break;
    }

    if (hme_muxer_sample(muxer, HME_TRACK_VIDEO, (uint32_t)size, 1 / fps, hme_encoder_is_key(encoder)) != HME_OK)
    {
      return fail("mux");
    }
    if (!fragmented)
    {
      if (!put(out, hme_encoder_output(encoder), (size_t)size))
      {
        return fail("write");
      }
    }
    else
    {
      if (pending_size + (size_t)size > pending_capacity)
      {
        const size_t needed = pending_size + (size_t)size;
        pending_capacity = needed > SIZE_MAX / 2 ? needed : needed * 2;
        pending = realloc(pending, pending_capacity);
        if (!pending)
        {
          return fail("out of memory");
        }
      }
      memcpy(pending + pending_size, hme_encoder_output(encoder), (size_t)size);
      pending_size += (size_t)size;
    }
    bytes += (uint64_t)size;
    ++count;
  }
  if (!count)
  {
    return fail("the input holds no complete frame");
  }

  if (!fragmented)
  {
    const int32_t size = hme_muxer_end(muxer);
    const uint64_t mdat = hme_muxer_mdat_size(muxer);
    uint8_t patch[8];
    for (int i = 0; i < 8; ++i)
    {
      patch[i] = (uint8_t)(mdat >> (56 - 8 * i));
    }
    if (size < 0 || !put(out, hme_muxer_output(muxer), (size_t)size) ||
        (out && (fseek(out, HME_MDAT_SIZE_OFFSET, SEEK_SET) || !put(out, patch, 8))))
    {
      return fail("write");
    }
  }
  if (out && fclose(out))
  {
    return fail("write");
  }
  fclose(in);
  free(pending);
  hme_muxer_destroy(muxer);
  hme_encoder_destroy(encoder);

  printf("{\"frames\":%u,\"seconds\":%.6f,\"fps\":%.2f,\"msPerFrame\":%.3f,\"slowestMs\":%.3f,\"bytes\":%llu,\"kbps\":%.1f}\n",
         count, encoding, count / encoding, encoding * 1000 / count, slowest * 1000,
         (unsigned long long)bytes, (double)bytes * 8 / 1000 / (count / fps));
  return 0;
}
