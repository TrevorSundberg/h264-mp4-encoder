// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Between the parts of the audio encoder: hme_audio.c turns any raw audio into planar floats at a
// rate and in a channel order that the codec has, and hme_aac.c and hme_opus.c encode those.
#pragma once
#include <stddef.h>
#include <stdint.h>

enum
{
  HME_AUDIO_MAX_CHANNELS = 8,
};

// The sine of an angle in full turns: hme_sine(0.25) is 1, and hme_sine(t + 0.25) is the cosine of t.
// libc's needs 8 KB, as it has to be exact for huge angles too. The error of this is below 1e-13.
double hme_sine(double turns);

// ---------------------------------------------------------------------------------------
// The transform of both codecs: X[k] = sum over n < 2N of x[n] cos(pi / N (n + 1/2 + N/2) (k + 1/2)),
// not scaled. x is already windowed.
// ---------------------------------------------------------------------------------------
typedef struct hme_mdct hme_mdct;

// size is N, the number of coefficients: a multiple of 4 with no prime factors but 2, 3 and 5.
hme_mdct *hme_mdct_create(uint32_t size);
void hme_mdct_destroy(hme_mdct *mdct);
// Reads 2N samples and writes N coefficients. They must not overlap.
void hme_mdct_forward(hme_mdct *mdct, const float *samples, float *coefficients);

// ---------------------------------------------------------------------------------------
// The codecs. Samples are planar, one pointer per channel, with a full scale of -1 to 1; louder
// ones are allowed. Each encoder depends on nothing but its own state, so the same input gives the
// same bytes. bitrate is in bits per second, for all channels together.
// ---------------------------------------------------------------------------------------

// AAC-LC. sample_rate is one of the 13 rates that AAC has an index for. Channels are in the order
// of the standard: C; L R; C L R; C L R Cs; C L R Ls Rs; C L R Ls Rs LFE; (not 7;) C L R Ls Rs Lb Rb LFE.
enum
{
  HME_AAC_FRAME = 1024,
};
typedef struct hme_aac hme_aac;
hme_aac *hme_aac_create(uint32_t sample_rate, uint32_t channels, uint32_t bitrate);
void hme_aac_destroy(hme_aac *aac);
// Samples by which decoded sound is late, including the overlap of the first frame.
uint32_t hme_aac_delay(const hme_aac *aac);
// The AudioSpecificConfig. Returns its size, at most 8 bytes.
uint32_t hme_aac_config(const hme_aac *aac, uint8_t *out);
// The largest packet that hme_aac_encode can return.
uint32_t hme_aac_max_packet(const hme_aac *aac);
// Encodes HME_AAC_FRAME samples per channel into a raw_data_block. Returns its size.
uint32_t hme_aac_encode(hme_aac *aac, const float *const *samples, uint8_t *out);

// Opus, always at 48 kHz in packets of 20 ms. Channels are in the order of Vorbis: M; L R; L C R;
// L R Ls Rs; L C R Ls Rs; L C R Ls Rs LFE; L C R Ls Rs Cs LFE; L C R Ls Rs Lb Rb LFE.
enum
{
  HME_OPUS_FRAME = 960,
};
typedef struct hme_opus hme_opus;
hme_opus *hme_opus_create(uint32_t channels, uint32_t bitrate);
void hme_opus_destroy(hme_opus *opus);
// Samples at 48 kHz by which decoded sound is late: the pre-skip.
uint32_t hme_opus_delay(const hme_opus *opus);
// The OpusHead packet. Returns its size, at most 21 + HME_AUDIO_MAX_CHANNELS bytes.
uint32_t hme_opus_config(const hme_opus *opus, uint32_t input_rate, uint8_t *out);
uint32_t hme_opus_max_packet(const hme_opus *opus);
// Encodes HME_OPUS_FRAME samples per channel into one packet. Returns its size.
uint32_t hme_opus_encode(hme_opus *opus, const float *const *samples, uint8_t *out);
