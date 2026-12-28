// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// A small ISO base media (MP4) muxer for one H.264 track and one optional audio track.
// Box layouts follow ISO/IEC 14496-12, 14496-14, 14496-15 and the Opus-in-ISOBMFF mapping.
#include "hme.h"
#include <stdlib.h>
#include <string.h>

// Every user downloads this, and it is fast enough without unrolled loops and copies of functions.
#pragma clang attribute push(__attribute__((minsize)), apply_to = function)

#define MOVIE_TIMESCALE 1000
#define VIDEO_TIMESCALE 90000
#define MAX_CONFIG 256
// Audio and video are interleaved in runs of about this long, so players need not seek.
#define CHUNK_SECONDS 1.0

// A growable array. A failed allocation is latched in the muxer and reported once by the
// function that builds the headers.
typedef struct
{
  void *data;
  size_t count, capacity;
} array_t;

typedef struct
{
  uint32_t samples, ticks;
} time_run_t;

typedef struct
{
  uint64_t offset;
  uint32_t samples;
} chunk_t;

typedef struct
{
  uint32_t enabled, id, timescale;
  double seconds;       // Exact end time of the last sample.
  uint64_t ticks;       // The same, rounded to the timescale; rounding never accumulates.
  uint64_t base_ticks;  // Start of the current fragment.
  uint64_t bytes;       // Media bytes in the current fragment.
  uint32_t sample_count, key_count;
  double chunk_start;
  array_t sizes;     // uint32_t, bit 31 marks a sample that is not a key frame.
  array_t durations; // time_run_t
  array_t chunks;    // chunk_t
} track_t;

struct hme_muxer
{
  array_t out;
  uint32_t failed;
  uint64_t media_bytes;
  int last_track;
  uint32_t sequence;
  track_t tracks[HME_TRACK_COUNT];

  uint32_t width, height, matrix;
  uint8_t sps[MAX_CONFIG], pps[MAX_CONFIG];
  uint32_t sps_size, pps_size;

  uint32_t audio_codec, sample_rate, channels, audio_delay;
  uint8_t audio_config[MAX_CONFIG];
  uint32_t audio_config_size;
};

static void *push(hme_muxer *muxer, array_t *array, size_t item, size_t count)
{
  if (array->count + count > array->capacity)
  {
    size_t capacity = array->capacity ? array->capacity * 2 : 64;
    while (capacity < array->count + count)
    {
      capacity *= 2;
    }
    void *data = realloc(array->data, capacity * item);
    if (!data)
    {
      muxer->failed = 1;
      return NULL;
    }
    array->data = data;
    array->capacity = capacity;
  }
  void *result = (uint8_t *)array->data + array->count * item;
  array->count += count;
  return result;
}

static void put_bytes(hme_muxer *m, const void *bytes, size_t size)
{
  uint8_t *out = push(m, &m->out, 1, size);
  if (out && size)
  {
    memcpy(out, bytes, size);
  }
}

static void put_zeros(hme_muxer *m, size_t size)
{
  uint8_t *out = push(m, &m->out, 1, size);
  if (out)
  {
    memset(out, 0, size);
  }
}

static void put_8(hme_muxer *m, uint32_t v) { put_bytes(m, &(uint8_t){(uint8_t)v}, 1); }
static void put_16(hme_muxer *m, uint32_t v) { put_bytes(m, (uint8_t[]){(uint8_t)(v >> 8), (uint8_t)v}, 2); }
static void put_32(hme_muxer *m, uint32_t v)
{
  put_bytes(m, (uint8_t[]){(uint8_t)(v >> 24), (uint8_t)(v >> 16), (uint8_t)(v >> 8), (uint8_t)v}, 4);
}
static void put_64(hme_muxer *m, uint64_t v)
{
  put_32(m, (uint32_t)(v >> 32));
  put_32(m, (uint32_t)v);
}

static size_t box(hme_muxer *m, const char type[4])
{
  const size_t start = m->out.count;
  put_32(m, 0);
  put_bytes(m, type, 4);
  return start;
}

static size_t full_box(hme_muxer *m, const char type[4], uint32_t version, uint32_t flags)
{
  const size_t start = box(m, type);
  put_32(m, version << 24 | flags);
  return start;
}

static void patch_32(hme_muxer *m, size_t at, uint32_t v)
{
  if (!m->failed)
  {
    uint8_t *out = (uint8_t *)m->out.data + at;
    out[0] = (uint8_t)(v >> 24);
    out[1] = (uint8_t)(v >> 16);
    out[2] = (uint8_t)(v >> 8);
    out[3] = (uint8_t)v;
  }
}

static void end(hme_muxer *m, size_t start) { patch_32(m, start, (uint32_t)(m->out.count - start)); }

static int32_t finish(hme_muxer *m)
{
  if (m->failed)
  {
    return HME_ERROR_MEMORY;
  }
  return m->out.count > INT32_MAX ? HME_ERROR_ARGUMENT : (int32_t)m->out.count;
}

hme_muxer *hme_muxer_create(void)
{
  hme_muxer *m = calloc(1, sizeof(*m));
  if (m)
  {
    m->last_track = -1;
  }
  return m;
}

void hme_muxer_destroy(hme_muxer *m)
{
  if (m)
  {
    for (int i = 0; i < HME_TRACK_COUNT; ++i)
    {
      free(m->tracks[i].sizes.data);
      free(m->tracks[i].durations.data);
      free(m->tracks[i].chunks.data);
    }
    free(m->out.data);
    free(m);
  }
}

int32_t hme_muxer_video(hme_muxer *m, uint32_t width, uint32_t height, uint32_t matrix,
                        const uint8_t *sps, uint32_t sps_size, const uint8_t *pps, uint32_t pps_size)
{
  if (sps_size < 4 || sps_size > MAX_CONFIG || !pps_size || pps_size > MAX_CONFIG || width > 0xFFFF || height > 0xFFFF)
  {
    return HME_ERROR_ARGUMENT;
  }
  m->width = width + (width & 1);
  m->height = height + (height & 1);
  m->matrix = matrix;
  memcpy(m->sps, sps, sps_size);
  memcpy(m->pps, pps, pps_size);
  m->sps_size = sps_size;
  m->pps_size = pps_size;
  track_t *t = &m->tracks[HME_TRACK_VIDEO];
  t->enabled = 1;
  t->id = 1;
  t->timescale = VIDEO_TIMESCALE;
  return HME_OK;
}

int32_t hme_muxer_audio(hme_muxer *m, uint32_t codec, uint32_t sample_rate, uint32_t channels,
                        uint32_t delay, const uint8_t *config, uint32_t config_size)
{
  // OpusHead: magic (8), version, channels, pre-skip (2), rate (4), gain (2), mapping family.
  const uint32_t least = codec == HME_AUDIO_OPUS ? 19 : 2;
  const uint32_t most = codec == HME_AUDIO_OPUS ? MAX_CONFIG : 100;
  if (codec > HME_AUDIO_OPUS || !sample_rate || sample_rate > 0xFFFF * 4u || !channels || channels > 255 ||
      config_size < least || config_size > most)
  {
    return HME_ERROR_ARGUMENT;
  }
  if (codec == HME_AUDIO_OPUS &&
      (memcmp(config, "OpusHead", 8) || !config[9] || (config[18] && config_size < 21u + config[9])))
  {
    return HME_ERROR_ARGUMENT;
  }
  m->audio_codec = codec;
  m->sample_rate = sample_rate;
  m->channels = channels;
  m->audio_delay = codec == HME_AUDIO_OPUS ? config[10] | (uint32_t)config[11] << 8 : delay;
  memcpy(m->audio_config, config, config_size);
  m->audio_config_size = config_size;
  track_t *t = &m->tracks[HME_TRACK_AUDIO];
  t->enabled = 1;
  t->id = 2;
  t->timescale = codec == HME_AUDIO_OPUS ? 48000 : sample_rate;
  return HME_OK;
}

int32_t hme_muxer_sample(hme_muxer *m, uint32_t track, uint32_t size, double seconds, uint32_t is_key)
{
  if (track >= HME_TRACK_COUNT || size > INT32_MAX || !(seconds >= 0 && seconds < 1e6))
  {
    return HME_ERROR_ARGUMENT;
  }
  track_t *t = &m->tracks[track];
  if (!t->timescale)
  {
    // The video configuration arrives with the first encoded frame, after this may be called.
    if (track == HME_TRACK_AUDIO)
    {
      return HME_ERROR_ARGUMENT;
    }
    t->timescale = VIDEO_TIMESCALE;
  }

  const uint64_t until = (uint64_t)((t->seconds + seconds) * t->timescale + 0.5);
  if (until - t->ticks > UINT32_MAX)
  {
    return HME_ERROR_ARGUMENT; // Too long for the 32-bit field, or the timescale was changed.
  }

  if (m->last_track != (int)track || t->seconds - t->chunk_start >= CHUNK_SECONDS)
  {
    chunk_t *chunk = push(m, &t->chunks, sizeof(chunk_t), 1);
    if (chunk)
    {
      *chunk = (chunk_t){m->media_bytes, 0};
    }
    t->chunk_start = t->seconds;
    m->last_track = (int)track;
  }

  t->seconds += seconds;
  const uint32_t ticks = (uint32_t)(until - t->ticks);
  time_run_t *run = t->durations.count ? (time_run_t *)t->durations.data + t->durations.count - 1 : NULL;
  if (!run || run->ticks != ticks)
  {
    run = push(m, &t->durations, sizeof(time_run_t), 1);
    if (run)
    {
      *run = (time_run_t){0, ticks};
    }
  }
  uint32_t *entry = push(m, &t->sizes, sizeof(uint32_t), 1);
  if (entry)
  {
    *entry = size | (is_key ? 0 : 1u << 31);
  }
  if (m->failed)
  {
    return HME_ERROR_MEMORY;
  }
  ++run->samples;
  ++((chunk_t *)t->chunks.data)[t->chunks.count - 1].samples;
  t->ticks = until;
  t->bytes += size;
  t->key_count += !!is_key;
  ++t->sample_count;
  m->media_bytes += size;
  return HME_OK;
}

static void put_matrix(hme_muxer *m)
{
  static const uint32_t identity[9] = {0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000};
  for (int i = 0; i < 9; ++i)
  {
    put_32(m, identity[i]);
  }
}

/** Ticks at the start of a track that only prime the decoder and must not be played. */
static uint32_t pre_skip(const hme_muxer *m, const track_t *t)
{
  return t == &m->tracks[HME_TRACK_AUDIO] ? m->audio_delay : 0;
}

/** How long a track plays, in units of MOVIE_TIMESCALE. */
static uint64_t movie_time(const hme_muxer *m, const track_t *t)
{
  const uint32_t skip = pre_skip(m, t);
  if (!skip)
  {
    return (uint64_t)((double)t->ticks * MOVIE_TIMESCALE / t->timescale + 0.5);
  }
  // Players stop there, so round up, or they would cut off the last sound.
  return t->ticks > skip ? ((t->ticks - skip) * MOVIE_TIMESCALE + t->timescale - 1) / t->timescale : 0;
}

static void put_ftyp(hme_muxer *m, int fragmented)
{
  const size_t start = box(m, "ftyp");
  put_bytes(m, fragmented ? "iso5" : "isom", 4);
  put_32(m, 0x200);
  put_bytes(m, fragmented ? "iso5iso6mp41" : "isomiso2avc1mp41", fragmented ? 12 : 16);
  end(m, start);
}

static void put_video_entry(hme_muxer *m)
{
  const size_t entry = box(m, "avc1");
  put_zeros(m, 6);
  put_16(m, 1); // data_reference_index
  put_zeros(m, 16);
  put_16(m, m->width);
  put_16(m, m->height);
  put_32(m, 0x480000); // 72 dpi
  put_32(m, 0x480000);
  put_32(m, 0);
  put_16(m, 1); // frame_count
  put_zeros(m, 32);
  put_16(m, 24); // depth
  put_16(m, 0xFFFF);

  const size_t avcc = box(m, "avcC");
  put_8(m, 1);
  put_bytes(m, m->sps + 1, 3); // profile, compatibility, level
  put_8(m, 0xFC | 3);          // 4-byte NAL lengths
  put_8(m, 0xE0 | 1);
  put_16(m, m->sps_size);
  put_bytes(m, m->sps, m->sps_size);
  put_8(m, 1);
  put_16(m, m->pps_size);
  put_bytes(m, m->pps, m->pps_size);
  if (m->sps[1] >= 100) // The High profiles, which only browsers' encoders use
  {
    put_8(m, 0xFC | 1); // 4:2:0
    put_8(m, 0xF8);     // 8 bits of luma
    put_8(m, 0xF8);     // 8 bits of chroma
    put_8(m, 0);        // No extensions of the sequence parameter set
  }
  end(m, avcc);

  const size_t colr = box(m, "colr");
  put_bytes(m, "nclx", 4);
  put_16(m, 1); // BT.709 primaries, as sRGB
  put_16(m, 13); // sRGB transfer
  put_16(m, m->matrix == HME_MATRIX_BT601 ? 6 : 1);
  put_8(m, 0); // limited range
  end(m, colr);
  end(m, entry);
}

static void put_audio_entry(hme_muxer *m)
{
  const int opus = m->audio_codec == HME_AUDIO_OPUS;
  const size_t entry = box(m, opus ? "Opus" : "mp4a");
  put_zeros(m, 6);
  put_16(m, 1); // data_reference_index
  put_zeros(m, 8);
  put_16(m, m->channels);
  put_16(m, 16); // bits per sample
  put_32(m, 0);
  put_16(m, opus ? 48000 : m->sample_rate > 0xFFFF ? 0 : m->sample_rate); // 16.16 fixed point
  put_16(m, 0);

  const uint8_t *config = m->audio_config;
  if (opus)
  {
    // dOps stores the OpusHead fields big-endian and without the magic.
    const size_t dops = box(m, "dOps");
    put_8(m, 0);
    put_8(m, config[9]);
    put_16(m, config[10] | (uint32_t)config[11] << 8);
    put_32(m, config[12] | (uint32_t)config[13] << 8 | (uint32_t)config[14] << 16 | (uint32_t)config[15] << 24);
    put_16(m, config[16] | (uint32_t)config[17] << 8);
    put_bytes(m, config + 18, config[18] ? 3u + config[9] : 1u);
    end(m, dops);
  }
  else
  {
    // Every descriptor fits one length byte because the config is at most 100 bytes.
    const uint32_t size = m->audio_config_size;
    const size_t esds = full_box(m, "esds", 0, 0);
    put_8(m, 3); // ES_Descriptor
    put_8(m, 3 + (2 + 13 + 2 + size) + 3);
    put_16(m, 0); // ES_ID, which is always 0 in files
    put_8(m, 0);
    put_8(m, 4); // DecoderConfigDescriptor
    put_8(m, 13 + 2 + size);
    put_8(m, 0x40);       // MPEG-4 audio
    put_8(m, 5 << 2 | 1); // audio stream
    put_zeros(m, 3 + 4 + 4);
    put_8(m, 5); // DecoderSpecificInfo
    put_8(m, size);
    put_bytes(m, config, size);
    put_8(m, 6); // SLConfigDescriptor
    put_8(m, 1);
    put_8(m, 2);
    end(m, esds);
  }
  end(m, entry);
}

static void put_sample_tables(hme_muxer *m, const track_t *t, int video, uint64_t media_start, int wide)
{
  const time_run_t *runs = t->durations.data;
  const uint32_t *sizes = t->sizes.data;
  const chunk_t *chunks = t->chunks.data;

  size_t start = full_box(m, "stts", 0, 0);
  put_32(m, (uint32_t)t->durations.count);
  for (size_t i = 0; i < t->durations.count; ++i)
  {
    put_32(m, runs[i].samples);
    put_32(m, runs[i].ticks);
  }
  end(m, start);

  if (video && t->sample_count)
  {
    start = full_box(m, "stss", 0, 0);
    put_32(m, t->key_count);
    for (size_t i = 0; i < t->sizes.count; ++i)
    {
      if (!(sizes[i] >> 31))
      {
        put_32(m, (uint32_t)i + 1);
      }
    }
    end(m, start);
  }

  start = full_box(m, "stsc", 0, 0);
  const size_t count_at = m->out.count;
  uint32_t entries = 0;
  put_32(m, 0);
  for (size_t i = 0; i < t->chunks.count; ++i)
  {
    if (!i || chunks[i].samples != chunks[i - 1].samples)
    {
      put_32(m, (uint32_t)i + 1);
      put_32(m, chunks[i].samples);
      put_32(m, 1);
      ++entries;
    }
  }
  patch_32(m, count_at, entries);
  end(m, start);

  start = full_box(m, "stsz", 0, 0);
  put_32(m, 0);
  put_32(m, (uint32_t)t->sizes.count);
  for (size_t i = 0; i < t->sizes.count; ++i)
  {
    put_32(m, sizes[i] & 0x7FFFFFFF);
  }
  end(m, start);

  start = full_box(m, wide ? "co64" : "stco", 0, 0);
  put_32(m, (uint32_t)t->chunks.count);
  for (size_t i = 0; i < t->chunks.count; ++i)
  {
    const uint64_t offset = media_start + chunks[i].offset;
    if (wide)
    {
      put_64(m, offset);
    }
    else
    {
      put_32(m, (uint32_t)offset);
    }
  }
  end(m, start);
}

/** Says that `count` samples are in the one group of the track. */
static void put_group(hme_muxer *m, uint32_t count)
{
  const size_t start = full_box(m, "sbgp", 0, 0);
  put_bytes(m, "roll", 4);
  put_32(m, 1);
  put_32(m, count);
  put_32(m, 1);
  end(m, start);
}

/** Opus needs 80 ms to sound right after a jump, which files have to say. Usual packets have 20 ms. */
static void put_roll(hme_muxer *m, const track_t *t)
{
  const uint32_t ticks = t->durations.count ? ((const time_run_t *)t->durations.data)->ticks : 0;
  const uint32_t packets = ticks ? (3840 + ticks - 1) / ticks : 4;
  const size_t start = full_box(m, "sgpd", 1, 0);
  put_bytes(m, "roll", 4);
  put_32(m, 2); // Bytes in an entry
  put_32(m, 1);
  put_16(m, 0x10000 - packets);
  end(m, start);
  if (t->sample_count)
  {
    put_group(m, t->sample_count);
  }
}

static int is_opus(const hme_muxer *m, const track_t *t)
{
  return t == &m->tracks[HME_TRACK_AUDIO] && m->audio_codec == HME_AUDIO_OPUS;
}

static void put_track(hme_muxer *m, int index, uint64_t media_start, int wide)
{
  const track_t *t = &m->tracks[index];
  const int video = index == HME_TRACK_VIDEO;

  const size_t trak = box(m, "trak");
  size_t start = full_box(m, "tkhd", 1, 3); // enabled, in movie
  put_zeros(m, 16);                         // Dates are left unset so equal input gives equal output.
  put_32(m, t->id);
  put_32(m, 0);
  put_64(m, movie_time(m, t));
  put_zeros(m, 8);
  put_16(m, 0); // layer
  put_16(m, 0); // alternate_group
  put_16(m, video ? 0 : 0x100);
  put_16(m, 0);
  put_matrix(m);
  put_32(m, video ? m->width << 16 : 0);
  put_32(m, video ? m->height << 16 : 0);
  end(m, start);

  const uint32_t skip = pre_skip(m, t);
  if (skip)
  {
    const size_t edts = box(m, "edts");
    start = full_box(m, "elst", 1, 0);
    put_32(m, 1);
    put_64(m, movie_time(m, t)); // 0 in a fragmented file, which means all of it
    put_64(m, skip);
    put_32(m, 0x10000);
    end(m, start);
    end(m, edts);
  }

  const size_t mdia = box(m, "mdia");
  start = full_box(m, "mdhd", 1, 0);
  put_zeros(m, 16);
  put_32(m, t->timescale);
  put_64(m, t->ticks);
  put_16(m, 0x55C4); // "und"
  put_16(m, 0);
  end(m, start);

  start = full_box(m, "hdlr", 0, 0);
  put_32(m, 0);
  put_bytes(m, video ? "vide" : "soun", 4);
  put_zeros(m, 12);
  put_bytes(m, video ? "VideoHandler" : "SoundHandler", 13);
  end(m, start);

  const size_t minf = box(m, "minf");
  start = video ? full_box(m, "vmhd", 0, 1) : full_box(m, "smhd", 0, 0);
  put_zeros(m, video ? 8 : 4);
  end(m, start);

  const size_t dinf = box(m, "dinf");
  const size_t dref = full_box(m, "dref", 0, 0);
  put_32(m, 1);
  end(m, full_box(m, "url ", 0, 1)); // media is in this file
  end(m, dref);
  end(m, dinf);

  const size_t stbl = box(m, "stbl");
  start = full_box(m, "stsd", 0, 0);
  put_32(m, 1);
  if (video)
  {
    put_video_entry(m);
  }
  else
  {
    put_audio_entry(m);
  }
  end(m, start);
  put_sample_tables(m, t, video, media_start, wide);
  if (is_opus(m, t))
  {
    put_roll(m, t);
  }
  end(m, stbl);
  end(m, minf);
  end(m, mdia);
  end(m, trak);
}

static void put_moov(hme_muxer *m, uint64_t media_start, int wide, int fragmented)
{
  uint64_t duration = 0;
  for (int i = 0; i < HME_TRACK_COUNT; ++i)
  {
    if (m->tracks[i].enabled && movie_time(m, &m->tracks[i]) > duration)
    {
      duration = movie_time(m, &m->tracks[i]);
    }
  }

  const size_t moov = box(m, "moov");
  const size_t mvhd = full_box(m, "mvhd", 1, 0);
  put_zeros(m, 16);
  put_32(m, MOVIE_TIMESCALE);
  put_64(m, duration);
  put_32(m, 0x10000); // rate
  put_16(m, 0x100);   // volume
  put_zeros(m, 10);
  put_matrix(m);
  put_zeros(m, 24);
  put_32(m, HME_TRACK_COUNT + 1); // next_track_ID
  end(m, mvhd);

  for (int i = 0; i < HME_TRACK_COUNT; ++i)
  {
    // Firefox cannot seek in a file with a track that is empty.
    if (m->tracks[i].enabled && (fragmented || m->tracks[i].sample_count))
    {
      put_track(m, i, media_start, wide);
    }
  }
  if (fragmented)
  {
    const size_t mvex = box(m, "mvex");
    for (int i = 0; i < HME_TRACK_COUNT; ++i)
    {
      if (m->tracks[i].enabled)
      {
        const size_t trex = full_box(m, "trex", 0, 0);
        put_32(m, m->tracks[i].id);
        put_32(m, 1);
        put_zeros(m, 12);
        end(m, trex);
      }
    }
    end(m, mvex);
  }
  end(m, moov);
}

static void put_mdat_header(hme_muxer *m, uint64_t media_bytes)
{
  put_32(m, 1); // size is in the 64-bit field
  put_bytes(m, "mdat", 4);
  put_64(m, media_bytes + 16);
}

int32_t hme_muxer_faststart(hme_muxer *m)
{
  if (!m->tracks[HME_TRACK_VIDEO].enabled)
  {
    return HME_ERROR_ARGUMENT;
  }
  // The offsets inside moov depend on its own size, so lay it out once to measure it.
  uint64_t media_start = 0;
  int wide = 0;
  for (int pass = 0; pass < 2; ++pass)
  {
    m->out.count = 0;
    put_ftyp(m, 0);
    put_moov(m, media_start, wide, 0);
    put_mdat_header(m, m->media_bytes);
    if (!pass && m->out.count + m->media_bytes > UINT32_MAX - (1u << 20))
    {
      wide = 1;
      m->out.count = 0;
      put_ftyp(m, 0);
      put_moov(m, 0, wide, 0);
      put_mdat_header(m, m->media_bytes);
    }
    media_start = m->out.count;
  }
  return finish(m);
}

int32_t hme_muxer_begin(hme_muxer *m)
{
  m->out.count = 0;
  put_ftyp(m, 0);
  put_mdat_header(m, 0);
  return finish(m);
}

int32_t hme_muxer_end(hme_muxer *m)
{
  if (!m->tracks[HME_TRACK_VIDEO].enabled)
  {
    return HME_ERROR_ARGUMENT;
  }
  const uint64_t media_start = HME_MDAT_SIZE_OFFSET + 8;
  m->out.count = 0;
  put_moov(m, media_start, media_start + m->media_bytes > UINT32_MAX, 0);
  return finish(m);
}

uint64_t hme_muxer_mdat_size(const hme_muxer *m) { return m->media_bytes + 16; }

int32_t hme_muxer_init_segment(hme_muxer *m)
{
  if (!m->tracks[HME_TRACK_VIDEO].enabled)
  {
    return HME_ERROR_ARGUMENT;
  }
  // The header must describe empty tracks even though samples may already be waiting.
  hme_muxer empty = *m;
  for (int i = 0; i < HME_TRACK_COUNT; ++i)
  {
    track_t *t = &empty.tracks[i];
    t->sample_count = t->key_count = 0;
    t->ticks = 0;
    t->sizes.count = t->durations.count = t->chunks.count = 0;
  }
  empty.out.count = 0;
  put_ftyp(&empty, 1);
  put_moov(&empty, 0, 0, 1);
  m->out = empty.out;
  m->failed |= empty.failed;
  return finish(m);
}

int32_t hme_muxer_fragment(hme_muxer *m)
{
  size_t offset_at[HME_TRACK_COUNT] = {0};
  uint64_t total = 0;
  m->out.count = 0;

  const size_t moof = box(m, "moof");
  const size_t mfhd = full_box(m, "mfhd", 0, 0);
  put_32(m, ++m->sequence);
  end(m, mfhd);
  for (int i = 0; i < HME_TRACK_COUNT; ++i)
  {
    track_t *t = &m->tracks[i];
    if (!t->enabled || !t->sample_count)
    {
      continue;
    }
    const size_t traf = box(m, "traf");
    size_t start = full_box(m, "tfhd", 0, 0x20000); // default-base-is-moof
    put_32(m, t->id);
    end(m, start);
    start = full_box(m, "tfdt", 1, 0);
    put_64(m, t->base_ticks);
    end(m, start);

    // data-offset, sample-duration, sample-size, sample-flags
    start = full_box(m, "trun", 0, 0x1 | 0x100 | 0x200 | 0x400);
    put_32(m, t->sample_count);
    offset_at[i] = m->out.count;
    put_32(m, 0);
    const time_run_t *run = t->durations.data;
    const uint32_t *sizes = t->sizes.data;
    uint32_t used = 0;
    for (uint32_t s = 0; s < t->sample_count; ++s)
    {
      while (used == run->samples)
      {
        ++run;
        used = 0;
      }
      ++used;
      put_32(m, run->ticks);
      put_32(m, sizes[s] & 0x7FFFFFFF);
      put_32(m, sizes[s] >> 31 ? 0x1010000 : 0x2000000); // depends on others and not sync, or independent
    }
    end(m, start);
    if (is_opus(m, t))
    {
      put_group(m, t->sample_count);
    }
    end(m, traf);
  }
  end(m, moof);

  uint64_t offset = m->out.count + 16;
  for (int i = 0; i < HME_TRACK_COUNT; ++i)
  {
    track_t *t = &m->tracks[i];
    if (offset_at[i])
    {
      patch_32(m, offset_at[i], (uint32_t)offset);
    }
    offset += t->bytes;
    total += t->bytes;
    t->base_ticks = t->ticks;
    t->bytes = 0;
    t->sample_count = t->key_count = 0;
    t->sizes.count = t->durations.count = t->chunks.count = 0;
  }
  m->last_track = -1;
  put_mdat_header(m, total);
  return offset > INT32_MAX ? HME_ERROR_ARGUMENT : finish(m);
}

const uint8_t *hme_muxer_output(const hme_muxer *m) { return m->out.data; }

#pragma clang attribute pop
