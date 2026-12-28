// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Drives the encoder and muxer through the public API with hostile sizes, pixels and options.
// Every clip is encoded with two different fills of the heap (see guard.h), so overflows and reads of
// uninitialized memory both show up.
#define HME_NO_EXPORTS
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "guard.h"
#include "../hme_encoder.c"
#include "../hme_color.c"
#include "../hme_muxer.c"

static uint32_t mix(uint32_t x)
{
  x = (x ^ x >> 16) * 0x45D9F3Bu;
  x = (x ^ x >> 16) * 0x45D9F3Bu;
  return x ^ x >> 16;
}

enum
{
  NOISE,
  CHECKER_PIXEL,
  CHECKER_MACROBLOCK,
  FLASH,
  GRADIENT,
  MIXED, // Per macroblock: flat, still, noise or moving, so skipped and coded ones alternate.
  CONTENT_COUNT,
};

// The caller only sees bytes, so the same pattern serves every pixel format.
static void paint(uint8_t *out, size_t size, uint32_t width, int content, uint32_t frame)
{
  for (size_t i = 0; i < size; ++i)
  {
    const uint32_t x = (uint32_t)(i % width), y = (uint32_t)(i / width);
    const uint32_t noise = mix((uint32_t)i * 31 + frame * 0x9E3779B1u), still = mix((uint32_t)i * 31);
    const uint32_t kind = mix(x / 16 * 7 + y / 16 * 1009 + frame / 2 * 13) & 3;
    const uint32_t values[CONTENT_COUNT] = {
        noise,
        (x + y + frame) & 1 ? 255 : 0,
        (x / 16 + y / 16 + frame) & 1 ? 255 : 0,
        frame & 1 ? 255 : 0,
        x * 2 + y + frame * 5 + (noise & 7),
        kind == 0 ? 128 : kind == 1 ? still : kind == 2 ? noise : x * 5 + y * 3 + frame * 4,
    };
    out[i] = (uint8_t)values[content];
  }
}

typedef struct
{
  uint32_t width, height, format, gop, denoise, kbps, speed, qp, nalu_bytes, frames;
  int content;
  uint32_t first_speed; // Speed of frame 0.
  uint32_t vary;        // Changes speed and qp on every frame.
  uint32_t split;       // Encodes every group with its own encoder object.
  uint32_t stored;      // Goes through hme_encoder_store.
  double fps;
} clip_t;

static uint32_t read_32(const uint8_t *p) { return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3]; }
static uint64_t read_64(const uint8_t *p) { return (uint64_t)read_32(p) << 32 | read_32(p + 4); }

static uint64_t hash_bytes(uint64_t hash, const uint8_t *p, size_t size)
{
  for (size_t i = 0; i < size; ++i)
  {
    hash = (hash ^ p[i]) * 1099511628211u;
  }
  return hash;
}

// first_mb_in_slice is the Exp-Golomb code right after the NAL header.
static uint32_t first_macroblock(const uint8_t *nal)
{
  uint32_t zeros = 0, value = 0;
  while (!(nal[1 + zeros / 8] >> (7 - zeros % 8) & 1))
  {
    ++zeros;
  }
  for (uint32_t bit = zeros; bit <= 2 * zeros; ++bit)
  {
    value = value << 1 | (nal[1 + bit / 8] >> (7 - bit % 8) & 1);
  }
  return value - 1;
}

// Walks one length-prefixed access unit.
static void check_access_unit(const uint8_t *p, size_t size, uint32_t macroblocks, uint32_t is_key)
{
  int64_t previous = -1;
  for (size_t at = 0; at < size;)
  {
    const uint32_t length = size - at >= 4 ? read_32(p + at) : 0;
    at += 4;
    if (length < 2 || length > size - at)
    {
      check("NAL length", 0, length);
      return;
    }
    const uint8_t *nal = p + at;
    check("NAL type", (nal[0] & 31) == (is_key ? 5 : 1), nal[0]);
    // A slice that starts where the last one did means that one held no macroblock.
    const uint32_t first = first_macroblock(nal);
    check("slice order", previous < 0 ? !first : first > previous && first < macroblocks, first);
    previous = first;
    for (uint32_t i = 2; i < length; ++i)
    {
      check("emulation prevention", nal[i - 2] || nal[i - 1] || nal[i] > 2, i);
    }
    at += length;
  }
}

static hme_encoder *open_clip(const clip_t *c)
{
  return hme_encoder_create(c->width, c->height, c->gop, c->denoise, HME_MATRIX_BT709, c->fps, c->kbps);
}

// Encodes a clip and returns a hash of the bitstream and of the pictures it should decode to.
static uint64_t encode(const clip_t *c)
{
  uint64_t hash = 14695981039346656037u;
  uint8_t sps[MAX_PARAMETER_SET], pps[MAX_PARAMETER_SET];
  uint32_t group = 0;
  hme_encoder *encoder = open_clip(c);
  for (uint32_t frame = 0; encoder && frame < c->frames; ++frame)
  {
    if (c->split && frame && frame % c->gop == 0)
    {
      hme_encoder_destroy(encoder);
      encoder = open_clip(c);
      if (!encoder)
      {
        break;
      }
      hme_encoder_begin_group(encoder, ++group);
    }
    const uint32_t speed = c->vary ? mix(frame + 1) % 11 : frame ? c->speed : c->first_speed;
    hme_encoder_rate(encoder, speed, c->vary ? 10 + mix(frame + 99) % 42 : c->qp, c->kbps, c->fps, c->nalu_bytes);
    uint8_t *input = hme_encoder_input(encoder, c->format);
    if (!input)
    {
      break;
    }
    paint(input, hme_encoder_input_size(encoder, c->format), c->width * (hme_pixel_bytes(c->format) ? hme_pixel_bytes(c->format) : 1), c->content, frame);
    uint8_t *stored = c->stored ? hme_encoder_store(encoder, c->format) : NULL;
    const int32_t size = c->stored ? hme_encoder_encode_stored(encoder, stored) : hme_encoder_encode(encoder, c->format);
    hme_free(stored);
    check("encode", size > 0, size);
    if (size <= 0)
    {
      break;
    }
    const uint32_t macroblocks = align_16(c->width) / 16 * (align_16(c->height) / 16);
    check_access_unit(hme_encoder_output(encoder), (size_t)size, macroblocks, hme_encoder_is_key(encoder));
    hash = hash_bytes(hash, hme_encoder_output(encoder), (size_t)size);
    // The reference picture too: it can go wrong without changing the bitstream.
    for (int plane = 0; plane < 3; ++plane)
    {
      for (uint32_t y = 0; y < (plane ? c->height / 2 : c->height); ++y)
      {
        hash = hash_bytes(hash, encoder->persist->ref.yuv[plane] + (int)y * encoder->persist->ref.stride[plane], plane ? c->width / 2 : c->width);
      }
    }

    // An MP4 stores the parameter sets once, so no later key frame may need different ones.
    if (!frame)
    {
      memcpy(sps, hme_encoder_sps(encoder), hme_encoder_sps_size(encoder));
      memcpy(pps, hme_encoder_pps(encoder), hme_encoder_pps_size(encoder));
    }
    check("constant SPS", !memcmp(sps, hme_encoder_sps(encoder), hme_encoder_sps_size(encoder)), frame);
    check("constant PPS", !memcmp(pps, hme_encoder_pps(encoder), hme_encoder_pps_size(encoder)), frame);
  }
  check("create", encoder != NULL, c->width);
  hme_encoder_destroy(encoder);
  return hash;
}

static void check_encoder(void)
{
  static const uint32_t sizes[][2] = {{2, 2}, {2, 16}, {16, 2}, {18, 34}, {98, 66}, {48, 80}, {1, 1}, {15, 33}, {64, 47}};
  static const uint32_t nalu_bytes[] = {0, 1, 100, 1500}, gops[] = {0, 1, 2, 20}, rates[] = {0, 0, 1, 800000};
  static const double fps[] = {0.1, 30, 1000, 1e-300, 1e300};
  uint32_t n = 0;
  for (size_t s = 0; s < sizeof(sizes) / sizeof(*sizes); ++s)
  {
    for (int content = 0; content < CONTENT_COUNT; ++content)
    {
      for (uint32_t qp = 10; qp <= 51; qp += 41)
      {
        for (uint32_t option = 0; option < 4; ++option, ++n)
        {
          clip_t c = {.width = sizes[s][0], .height = sizes[s][1], .format = n % HME_FORMAT_COUNT, .qp = qp, .frames = 5, .content = content};
          c.speed = c.first_speed = mix(n) % 11;
          c.gop = gops[mix(n + 1000) % 4];
          c.nalu_bytes = nalu_bytes[option];
          c.kbps = rates[mix(n + 2000) % 4];
          c.fps = fps[mix(n + 3000) % 5];
          c.denoise = mix(n + 4000) & 1;
          c.vary = mix(n + 5000) & 1;
          heap_fill = 0;
          const uint64_t zeros = encode(&c);
          heap_fill = 0xFF;
          check("independent of heap contents", zeros == encode(&c), n);
        }
      }
    }
  }

  // Deblocking first runs after a frame that skipped it.
  clip_t late = {.width = 64, .height = 64, .format = HME_FORMAT_I420, .qp = 24, .frames = 4, .first_speed = 10, .fps = 30};
  for (late.content = 0; late.content < CONTENT_COUNT; ++late.content)
  {
    heap_fill = 0;
    const uint64_t zeros = encode(&late);
    heap_fill = 0xFF;
    check("late deblocking", zeros == encode(&late), late.content);
  }

  // Separate objects must produce the same groups as a single one at a constant quantizer.
  clip_t groups = {.width = 64, .height = 48, .format = HME_FORMAT_I420, .gop = 3, .qp = 24, .frames = 9, .content = GRADIENT, .fps = 30};
  for (uint32_t option = 0; option < 8; ++option)
  {
    groups.denoise = option & 1;
    groups.speed = groups.first_speed = option >> 1 & 1;
    groups.content = option & 4 ? GRADIENT : MIXED;
    groups.split = 0;
    const uint64_t together = encode(&groups);
    groups.split = 1;
    check("independent groups", together == encode(&groups), option);
  }

  clip_t stored = {.width = 34, .height = 18, .gop = 2, .qp = 20, .frames = 4, .content = MIXED, .fps = 30};
  for (stored.format = 0; stored.format < HME_FORMAT_COUNT; ++stored.format)
  {
    stored.stored = 0;
    const uint64_t direct = encode(&stored);
    stored.stored = 1;
    check("stored frames", direct == encode(&stored), stored.format);
  }
}

// The rows and columns of a plane, whose pixels have the given bytes, that an even picture has at the
// place of (x, y): the last ones again at the edges of an odd one.
static void extend(const uint8_t *in, uint32_t width, uint32_t height, uint8_t *out, uint32_t bytes)
{
  const uint32_t even = align_2(width);
  for (uint32_t y = 0; y < align_2(height); ++y)
  {
    for (uint32_t x = 0; x < even; ++x)
    {
      const uint32_t from = (y < height ? y : height - 1) * width + (x < width ? x : width - 1);
      memcpy(out + (size_t)(y * even + x) * bytes, in + (size_t)from * bytes, bytes);
    }
  }
}

// An odd frame must give the same as the even one in which the last column and row are repeated.
static void check_odd_sizes(void)
{
  static const uint32_t sizes[][2] = {{1, 1}, {3, 2}, {2, 3}, {17, 33}, {31, 32}, {32, 31}, {63, 49}, {101, 77}};
  for (uint32_t n = 0; n < sizeof(sizes) / sizeof(*sizes) * HME_FORMAT_COUNT * 4; ++n)
  {
    const uint32_t format = n % HME_FORMAT_COUNT, way = n / HME_FORMAT_COUNT % 4;
    const uint32_t *size = sizes[n / HME_FORMAT_COUNT / 4], width = size[0], height = size[1];
    const uint32_t denoise = way & 1, is_stored = way >> 1;
    hme_encoder *odd = hme_encoder_create(width, height, 0, denoise, HME_MATRIX_BT709, 30, 0);
    hme_encoder *even = hme_encoder_create(align_2(width), align_2(height), 0, denoise, HME_MATRIX_BT709, 30, 0);
    for (uint32_t frame = 0; odd && even && frame < 3; ++frame)
    {
      uint8_t *in = hme_encoder_input(odd, format), *out = hme_encoder_input(even, format);
      if (!in || !out)
      {
        check("odd input", 0, n);
        break;
      }
      paint(in, hme_encoder_input_size(odd, format), width * 4, GRADIENT, frame);
      if (hme_pixel_bytes(format))
      {
        extend(in, width, height, out, hme_pixel_bytes(format));
      }
      else
      {
        // The chroma of an odd size is already complete.
        const size_t pixels = (size_t)align_2(width) * align_2(height);
        extend(in, width, height, out, 1);
        memcpy(out + pixels, in + (size_t)width * height, pixels / 2);
      }
      int32_t results[2];
      for (int i = 0; i < 2; ++i)
      {
        hme_encoder *encoder = i ? even : odd;
        hme_encoder_rate(encoder, 0, 14, 0, 30, 0);
        uint8_t *stored = is_stored ? hme_encoder_store(encoder, format) : NULL;
        results[i] = is_stored ? hme_encoder_encode_stored(encoder, stored) : hme_encoder_encode(encoder, format);
        hme_free(stored);
      }
      check("odd frame", results[0] > 0 && results[0] == results[1] &&
                             !memcmp(hme_encoder_output(odd), hme_encoder_output(even), (size_t)results[0]), n);
      check("odd parameter sets", odd->sps_size == even->sps_size && !memcmp(odd->sps, even->sps, odd->sps_size), n);
    }
    check("create an odd size", odd && even, n);
    hme_encoder_destroy(odd);
    hme_encoder_destroy(even);
  }
}

// Encodes flat luma boxes on a background and returns the largest reconstruction error.
static int box_error(uint32_t width, uint32_t height, uint32_t speed, uint32_t denoise)
{
  hme_encoder *encoder = hme_encoder_create(width, height, 0, denoise, HME_MATRIX_BT709, 30, 0);
  if (!encoder)
  {
    return -1;
  }
  hme_encoder_rate(encoder, speed, 12, 0, 30, 0);
  int worst = 0;
  for (uint32_t frame = 0; frame < 2; ++frame)
  {
    uint8_t *input = hme_encoder_input(encoder, HME_FORMAT_I420);
    if (!input)
    {
      break;
    }
    const size_t pixels = (size_t)width * height;
    memset(input + pixels, 128, pixels / 2);
    for (size_t i = 0; i < pixels; ++i)
    {
      input[i] = !frame ? 16 : i % width / 16 % 3 == 1 && i / width / 16 % 3 == 1 ? 235 : 20;
    }
    if (hme_encoder_encode(encoder, HME_FORMAT_I420) <= 0)
    {
      break;
    }
    for (int plane = 0; plane < 3; ++plane)
    {
      const uint32_t w = plane ? width / 2 : width, h = plane ? height / 2 : height;
      const uint8_t *source = input + (plane ? pixels + (size_t)(plane - 1) * (pixels / 4) : 0);
      for (uint32_t i = 0; i < w * h; ++i)
      {
        const int error = encoder->persist->ref.yuv[plane][i / w * (uint32_t)encoder->persist->ref.stride[plane] + i % w] - source[i];
        worst = ABS(error) > worst ? ABS(error) : worst;
      }
    }
  }
  hme_encoder_destroy(encoder);
  return worst;
}

static void check_quality(void)
{
  // The DC of a whole macroblock must not wrap when a bright box appears on a dark background.
  for (uint32_t speed = 0; speed <= 10; ++speed)
  {
    const int error = box_error(96, 96, speed, 0);
    check("macroblock DC overflow", error >= 0 && error < 16, speed * 1000 + error);
  }
  // Planes too small for the denoiser must still reach the encoder.
  for (uint32_t side = 2; side <= 12; side += 2)
  {
    const int error = box_error(side, side, 0, 1);
    check("denoise a small frame", error >= 0 && error < 16, side * 1000 + error);
  }
}

static void check_limits(void)
{
  check("oversized allocation", !hme_alloc(SIZE_MAX) && !hme_alloc(SIZE_MAX - 62), 0);
  static const uint32_t refused[][2] = {{0, 16}, {16, 0}, {8177, 16}, {16, 8177}, {8178, 16}, {16, 8178}, {8176, 8176}, {UINT32_MAX - 1, 2}, {65536, 65536}};
  for (size_t i = 0; i < sizeof(refused) / sizeof(*refused); ++i)
  {
    check("unsupported size", !hme_encoder_create(refused[i][0], refused[i][1], 1, 0, 0, 30, 0), (long long)i);
  }
  check("unsupported rate", !hme_encoder_create(16, 16, 1, 0, 0, 0, 0) && !hme_encoder_create(16, 16, 1, 0, 0, 0.0 / 0.0, 0), 0);

  // The largest frame must fit the 32-bit sizes the vendored encoder uses.
  H264E_create_param_t largest;
  memset(&largest, 0, sizeof(largest));
  largest.width = MAX_SIDE;
  largest.height = MAX_MACROBLOCKS / (MAX_SIDE / 16) * 16;
  largest.const_input_flag = largest.temporal_denoise_flag = 1;
  int persist = 0, scratch = 0;
  check("largest frame", H264E_sizeof(&largest, &persist, &scratch) == H264E_STATUS_SUCCESS && persist > 0 &&
                             scratch / 1024 >= largest.width / 16 * (largest.height / 16) / 1024 * (27 * 67 + 32) * 3 / 2, scratch);

  // Skip runs and slice addresses of frames over 65536 macroblocks need codes longer than 32 bits.
  static const uint32_t values[] = {0, 65534, 65535, 100000, 131071, MAX_MACROBLOCKS};
  for (uint32_t i = 0; i < sizeof(values) / sizeof(*values) * 32; ++i)
  {
    uint32_t words[4] = {0}, position = MAX(i % 32, 1), zeros = 0, value = 0;
    const uint8_t *bytes = (const uint8_t *)words;
    bs_t bits;
    h264e_bs_init_bits(&bits, words);
    h264e_bs_put_bits(&bits, position, 0);
    h264e_bs_put_golomb(&bits, values[i / 32]);
    h264e_bs_flush(&bits);
    while (position < 128 && !(bytes[position / 8] >> (7 - position % 8) & 1))
    {
      ++zeros;
      ++position;
    }
    for (const uint32_t end = position + zeros; position <= end && position < 128; ++position)
    {
      value = value << 1 | (bytes[position / 8] >> (7 - position % 8) & 1);
    }
    check("long Golomb code", zeros < 32 && value - 1 == values[i / 32], i);
  }

  // Table A-1: the bitrate must not exceed MaxBR of the chosen level.
  static const uint32_t rates[][5] = {{176, 144, 15, 170, 11}, {320, 240, 30, 1500, 20}, {1280, 720, 30, 14000, 31}, {1920, 1080, 30, 24000, 41}, {1920, 1080, 60, 55000, 50}};
  for (size_t i = 0; i < sizeof(rates) / sizeof(*rates); ++i)
  {
    const clip_t c = {.width = rates[i][0], .height = rates[i][1], .fps = rates[i][2], .kbps = rates[i][3]};
    hme_encoder *encoder = open_clip(&c);
    uint8_t *input = encoder ? hme_encoder_input(encoder, HME_FORMAT_I420) : NULL;
    if (input)
    {
      memset(input, 128, hme_encoder_input_size(encoder, HME_FORMAT_I420));
      hme_encoder_rate(encoder, 10, 33, c.kbps, c.fps, 0);
      check("encode", hme_encoder_encode(encoder, HME_FORMAT_I420) > 0, (long long)i);
      check("level for the bitrate", hme_encoder_sps(encoder)[3] >= rates[i][4], hme_encoder_sps(encoder)[3]);
    }
    hme_encoder_destroy(encoder);
  }

  // More bandwidth never means a smaller budget for the first key frame.
  int previous = 0;
  for (uint32_t kbps = 100000; kbps <= 800000; kbps += 50000)
  {
    const clip_t c = {.width = 16, .height = 16, .fps = 30, .kbps = kbps};
    hme_encoder *encoder = open_clip(&c);
    uint8_t *input = encoder ? hme_encoder_input(encoder, HME_FORMAT_I420) : NULL;
    if (input)
    {
      memset(input, 128, hme_encoder_input_size(encoder, HME_FORMAT_I420));
      hme_encoder_encode(encoder, HME_FORMAT_I420);
      check("key frame budget", encoder->persist->rc.bit_budget >= previous, kbps);
      previous = encoder->persist->rc.bit_budget;
    }
    hme_encoder_destroy(encoder);
  }
}

static const uint8_t *find(const hme_muxer *muxer, int32_t size, const char type[4])
{
  const uint8_t *out = hme_muxer_output(muxer);
  for (int32_t i = 0; i + 4 <= size; ++i)
  {
    if (!memcmp(out + i, type, 4))
    {
      return out + i + 4;
    }
  }
  return NULL;
}

static hme_muxer *open_muxer(void)
{
  static const uint8_t sps[] = {0x67, 0x42, 0xC0, 0x1E, 0x95}, pps[] = {0x68, 0xCE};
  hme_muxer *muxer = hme_muxer_create();
  if (muxer)
  {
    hme_muxer_video(muxer, 64, 64, HME_MATRIX_BT709, sps, sizeof(sps), pps, sizeof(pps));
  }
  return muxer;
}

static void check_muxer(void)
{
  // Chunk offsets around the point where 32 bits stop being enough. The media is imaginary.
  for (int64_t delta = -1500; delta <= 1500; delta += 100)
  {
    hme_muxer *muxer = open_muxer();
    const uint32_t second = (uint32_t)((int64_t)UINT32_MAX - (1 << 20) + delta - INT32_MAX);
    hme_muxer_sample(muxer, HME_TRACK_VIDEO, INT32_MAX, 1, 1);
    hme_muxer_sample(muxer, HME_TRACK_VIDEO, second, 1, 0);
    hme_muxer_sample(muxer, HME_TRACK_VIDEO, 5, 1, 0);
    const int32_t size = hme_muxer_faststart(muxer);
    const uint8_t *narrow = find(muxer, size, "stco"), *wide = find(muxer, size, "co64");
    check("one offset table", !narrow != !wide, delta);
    const uint64_t last = narrow ? read_32(narrow + 16) : wide ? read_64(wide + 24) : 0;
    check("chunk offset", last == (uint64_t)size + INT32_MAX + second, delta);
    hme_muxer_destroy(muxer);
  }

  // Rounded durations must add up, and a fragment must continue where the last one ended.
  hme_muxer *muxer = open_muxer();
  for (int fragment = 0; fragment < 3; ++fragment)
  {
    for (int i = 0; i < 100; ++i)
    {
      hme_muxer_sample(muxer, HME_TRACK_VIDEO, 10, 1 / 23.976, !i);
    }
    const int32_t size = hme_muxer_fragment(muxer);
    const uint8_t *tfdt = find(muxer, size, "tfdt"), *trun = find(muxer, size, "trun");
    check("fragment start", tfdt && read_64(tfdt + 4) == (uint64_t)(fragment * 100 / 23.976 * 90000 + 0.5), fragment);
    check("fragment offset", trun && read_32(trun + 8) == (uint32_t)size, fragment);
  }
  hme_muxer_destroy(muxer);

  // A duration that does not fit its 32-bit field is refused instead of being truncated.
  muxer = open_muxer();
  check("long duration", hme_muxer_sample(muxer, HME_TRACK_VIDEO, 10, 50000, 1) == HME_ERROR_ARGUMENT, 50000);

  uint8_t head[64] = "OpusHead\1\2";
  check("OpusHead", hme_muxer_audio(muxer, HME_AUDIO_OPUS, 48000, 2, 0, head, 19) == HME_OK, 0);
  head[9] = 8;
  head[18] = 1;
  check("OpusHead without its mapping", hme_muxer_audio(muxer, HME_AUDIO_OPUS, 48000, 8, 0, head, 19) == HME_ERROR_ARGUMENT, 0);
  hme_muxer_destroy(muxer);
}

// Lets each allocation fail in turn. Every call must report it, and nothing may leak.
static void check_exhaustion(void)
{
  const size_t before = live;
  for (size_t k = 1; k <= 24; ++k)
  {
    allocations = 0;
    fail_at = k;
    hme_encoder *encoder = hme_encoder_create(32, 32, 2, 1, HME_MATRIX_BT601, 30, 0);
    if (encoder)
    {
      const int has_input = hme_encoder_input(encoder, HME_FORMAT_RGBA) != NULL;
      const int32_t size = hme_encoder_encode(encoder, HME_FORMAT_RGBA);
      check("encode without memory", has_input || size < 0, size);
      hme_encoder_destroy(encoder);
    }
    hme_muxer *muxer = open_muxer();
    if (muxer)
    {
      int32_t worst = HME_OK;
      for (int i = 0; i < 200; ++i)
      {
        const int32_t result = hme_muxer_sample(muxer, HME_TRACK_VIDEO, 10, 1 + i % 2, 1);
        worst = result < worst ? result : worst;
      }
      const int32_t size = hme_muxer_faststart(muxer);
      check("mux without memory", worst == HME_OK || size == HME_ERROR_MEMORY, size);
      hme_muxer_destroy(muxer);
    }
  }
  fail_at = 0;
  check("leak", live == before, (long long)live);
}

int main(void)
{
  check_encoder();
  check_odd_sizes();
  check_quality();
  check_limits();
  check_muxer();
  check_exhaustion();
  check("leak", !live, (long long)live);
  printf(failures ? "%d stress failures\n" : "stress passed\n", failures);
  return !!failures;
}
