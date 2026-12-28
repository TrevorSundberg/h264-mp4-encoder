// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// The complete C ABI of the WebAssembly module. Nothing here needs a host import, so the
// same .wasm runs in browsers, Node, Deno, wasmtime, or any other runtime.
#pragma once
#include <stddef.h>
#include <stdint.h>

#if defined(__wasm__) && !defined(HME_NO_EXPORTS)
#define HME_API(name) __attribute__((export_name(#name))) name
#else
#define HME_API(name) name
#endif

enum
{
  HME_OK = 0,
  HME_ERROR_ARGUMENT = -1,
  HME_ERROR_MEMORY = -2,
  HME_ERROR_ENCODE = -3,
};

// Pixel layouts accepted by hme_encoder_encode. All are tightly packed.
enum
{
  HME_FORMAT_RGBA = 0,
  HME_FORMAT_BGRA = 1,
  HME_FORMAT_I420 = 2,
  HME_FORMAT_NV12 = 3,
  HME_FORMAT_RGB = 4,
  HME_FORMAT_BGR = 5,
  HME_FORMAT_COUNT = 6,
};

// Bytes per pixel, or 0 for the formats with separate planes.
static inline uint32_t hme_pixel_bytes(uint32_t format)
{
  return format <= HME_FORMAT_BGRA ? 4 : format >= HME_FORMAT_RGB ? 3 : 0;
}

enum
{
  HME_MATRIX_BT601 = 0,
  HME_MATRIX_BT709 = 1,
};

// ---------------------------------------------------------------------------------------
// H.264 encoder: raw frames in, length-prefixed (AVCC) access units out.
// ---------------------------------------------------------------------------------------
typedef struct hme_encoder hme_encoder;

// Returns null if the size is unsupported or memory ran out. A gop of 0 means that only the
// first frame is a key frame. fps and kbps only choose the H.264 level and buffer model. The video
// has an even size: the last column or row of an odd one is repeated. The planes of chroma then have
// one more column or row than half as many, for the last pixels.
hme_encoder *HME_API(hme_encoder_create)(uint32_t width, uint32_t height, uint32_t gop,
                                         uint32_t denoise, uint32_t matrix, double fps, uint32_t kbps);
void HME_API(hme_encoder_destroy)(hme_encoder *encoder);

// May be called before any frame. kbps of 0 selects constant quantization at qp.
void HME_API(hme_encoder_rate)(hme_encoder *encoder, uint32_t speed, uint32_t qp, uint32_t kbps,
                               double fps, uint32_t nalu_bytes);

// Where the caller writes the next frame. Allocated on first use; may grow (and so detach
// any view of) the linear memory. Null if memory ran out.
uint8_t *HME_API(hme_encoder_input)(hme_encoder *encoder, uint32_t format);
size_t hme_encoder_input_size(const hme_encoder *encoder, uint32_t format);

// Makes the next frame an IDR and drops all state carried over from earlier frames, so the
// result depends only on the frames of this group. Groups encoded by separate instances can
// therefore be concatenated. Adjacent groups must differ in the low bit of index.
void HME_API(hme_encoder_begin_group)(hme_encoder *encoder, uint32_t index);

// Encodes the frame in hme_encoder_input. Returns the access unit size, or HME_ERROR_*.
int32_t HME_API(hme_encoder_encode)(hme_encoder *encoder, uint32_t format);

// The same in two steps, to queue frames in their smallest form. store converts the frame in
// hme_encoder_input into a new hme_alloc block (null if memory ran out) that the caller frees
// after encoding it.
uint8_t *HME_API(hme_encoder_store)(hme_encoder *encoder, uint32_t format);
int32_t HME_API(hme_encoder_encode_stored)(hme_encoder *encoder, const uint8_t *stored);

const uint8_t *HME_API(hme_encoder_output)(const hme_encoder *encoder);
uint32_t HME_API(hme_encoder_is_key)(const hme_encoder *encoder);
const uint8_t *HME_API(hme_encoder_sps)(const hme_encoder *encoder);
uint32_t HME_API(hme_encoder_sps_size)(const hme_encoder *encoder);
const uint8_t *HME_API(hme_encoder_pps)(const hme_encoder *encoder);
uint32_t HME_API(hme_encoder_pps_size)(const hme_encoder *encoder);

// ---------------------------------------------------------------------------------------
// MP4 muxer: records sample metadata and writes box headers. It never sees the media bytes,
// so the caller is free to keep them wherever it likes (or to have already sent them away).
// ---------------------------------------------------------------------------------------
typedef struct hme_muxer hme_muxer;

enum
{
  HME_TRACK_VIDEO = 0,
  HME_TRACK_AUDIO = 1,
  HME_TRACK_COUNT = 2,
};

enum
{
  HME_AUDIO_AAC = 0,
  HME_AUDIO_OPUS = 1,
};

hme_muxer *HME_API(hme_muxer_create)(void);
void HME_API(hme_muxer_destroy)(hme_muxer *muxer);
// An odd size is rounded up, as in the encoder.
int32_t HME_API(hme_muxer_video)(hme_muxer *muxer, uint32_t width, uint32_t height, uint32_t matrix,
                                 const uint8_t *sps, uint32_t sps_size, const uint8_t *pps, uint32_t pps_size);
// config is the AudioSpecificConfig for AAC, or the OpusHead packet for Opus. Decoded AAC is late by
// `delay` samples, which are not to be played. For Opus, config says so.
int32_t HME_API(hme_muxer_audio)(hme_muxer *muxer, uint32_t codec, uint32_t sample_rate, uint32_t channels,
                                 uint32_t delay, const uint8_t *config, uint32_t config_size);
int32_t HME_API(hme_muxer_sample)(hme_muxer *muxer, uint32_t track, uint32_t size, double seconds, uint32_t is_key);

// Each of these builds headers readable through hme_muxer_output and returns their size.
//
// hme_muxer_faststart: everything that precedes the media (ftyp, moov, mdat header). The media
//   bytes of all samples follow in the order they were added.
// hme_muxer_begin / hme_muxer_end: for seekable files. begin is written first, then the media,
//   then end; finally hme_muxer_mdat_size patches the 8 big-endian bytes at HME_MDAT_SIZE_OFFSET.
// hme_muxer_init_segment / hme_muxer_fragment: fragmented MP4 for forward-only streams. The media
//   of a fragment follows its header, all video samples first and then all audio samples.
int32_t HME_API(hme_muxer_faststart)(hme_muxer *muxer);
int32_t hme_muxer_begin(hme_muxer *muxer);
int32_t hme_muxer_end(hme_muxer *muxer);
int32_t HME_API(hme_muxer_init_segment)(hme_muxer *muxer);
int32_t HME_API(hme_muxer_fragment)(hme_muxer *muxer);
const uint8_t *HME_API(hme_muxer_output)(const hme_muxer *muxer);
#define HME_MDAT_SIZE_OFFSET 40
uint64_t hme_muxer_mdat_size(const hme_muxer *muxer);

// ---------------------------------------------------------------------------------------
// Audio encoder: raw audio in, packets of AAC or Opus out.
// ---------------------------------------------------------------------------------------
typedef struct hme_audio hme_audio;

// Sample formats accepted by hme_audio_add. Integers use the whole range of their type.
enum
{
  HME_SAMPLE_U8 = 0,
  HME_SAMPLE_S8 = 1,
  HME_SAMPLE_S16 = 2,
  HME_SAMPLE_S24 = 3, // 3 bytes
  HME_SAMPLE_S32 = 4,
  HME_SAMPLE_F32 = 5,
  HME_SAMPLE_F64 = 6,
  HME_SAMPLE_A_LAW = 7,
  HME_SAMPLE_U_LAW = 8,
  HME_SAMPLE_COUNT = 9,
};

// The track gets a rate that the codec has and that keeps everything of `rate`, 1 to 8 channels, and
// about `bitrate` bits per second. Null if an argument is out of range or memory ran out.
hme_audio *HME_API(hme_audio_create)(uint32_t codec, uint32_t rate, uint32_t channels, uint32_t bitrate);
void HME_API(hme_audio_destroy)(hme_audio *audio);
// What the following samples are. Needed before the first ones, and may change at any time. speakers is
// the channel mask of a WAV file. The usual one is taken if it is 0 or does not fit.
int32_t HME_API(hme_audio_source)(hme_audio *audio, uint32_t rate, uint32_t channels, uint32_t speakers);
// Planar data has all samples of the first channel, then all of the second, and so on.
int32_t HME_API(hme_audio_add)(hme_audio *audio, const uint8_t *data, uint32_t frames, uint32_t format,
                               uint32_t planar, uint32_t big_endian);
// No more samples follow.
int32_t HME_API(hme_audio_finish)(hme_audio *audio);
// Encodes the next packet. Returns its size, or 0 if that takes more samples, or HME_ERROR_*.
int32_t HME_API(hme_audio_encode)(hme_audio *audio);
const uint8_t *HME_API(hme_audio_output)(const hme_audio *audio);
// Samples in the last packet, at the rate of the track. The very last packet may have fewer.
uint32_t HME_API(hme_audio_duration)(const hme_audio *audio);
// What hme_muxer_audio needs.
const uint8_t *HME_API(hme_audio_config)(const hme_audio *audio);
uint32_t HME_API(hme_audio_config_size)(const hme_audio *audio);
uint32_t HME_API(hme_audio_rate)(const hme_audio *audio);
uint32_t HME_API(hme_audio_channels)(const hme_audio *audio);
uint32_t HME_API(hme_audio_delay)(const hme_audio *audio);

// General allocation for the host to pass byte arrays in. Aligned to 64 bytes.
void *HME_API(hme_alloc)(size_t size);
void HME_API(hme_free)(void *pointer);

// ---------------------------------------------------------------------------------------
// Internal.
// ---------------------------------------------------------------------------------------
typedef struct
{
  uint8_t *y, *u, *v;
  uint32_t y_stride, uv_stride;
} hme_planes;

// Writes planes of an even size, also if width or height is odd. format is one of those without separate planes.
void hme_convert_rgb(const uint8_t *pixels, uint32_t width, uint32_t height, uint32_t format,
                     uint32_t matrix, const hme_planes *out);
void hme_split_nv12(const uint8_t *uv, uint32_t width, uint32_t height, const hme_planes *out);
