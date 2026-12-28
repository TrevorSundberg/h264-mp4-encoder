// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
#include "hme.h"
#include <stdlib.h>
#include <string.h>

#define H264E_MAX_THREADS 0
#define H264E_SVC_API 0
#define MINIH264_IMPLEMENTATION
#include "third_party/minih264/minih264e.h"

// Motion vectors are 16-bit quarter pixels, which caps each side below 8192. The largest
// H.264 level allows 139264 macroblocks.
#define MAX_SIDE 8176
#define MAX_MACROBLOCKS 139264
#define MAX_PARAMETER_SET 64

struct hme_encoder
{
  uint32_t width, height; // Of the input.
  uint32_t gop, matrix, denoise;
  uint32_t speed, qp, kbps, nalu_bytes;
  double fps;

  uint32_t frame_in_group;
  uint32_t group;

  H264E_persist_t *persist;
  H264E_scratch_t *scratch;
  uint8_t *converted;
  uint32_t converted_format;
  uint8_t *input;
  size_t input_capacity;

  uint8_t *output;
  uint32_t output_size;
  uint32_t is_key;
  uint8_t sps[MAX_PARAMETER_SET], pps[MAX_PARAMETER_SET];
  uint32_t sps_size, pps_size;
  uint32_t failed;
};

static void *aligned(size_t size) { return size > SIZE_MAX - 63 ? NULL : aligned_alloc(64, (size + 63) & ~(size_t)63); }

void *hme_alloc(size_t size) { return aligned(size); }
void hme_free(void *pointer) { free(pointer); }

static uint32_t align_16(uint32_t value) { return (value + 15) & ~15u; }
static uint32_t align_2(uint32_t value) { return (value + 1) & ~1u; }

static uint32_t clamp(uint32_t value, uint32_t low, uint32_t high)
{
  return value < low ? low : value > high ? high : value;
}

hme_encoder *hme_encoder_create(uint32_t width, uint32_t height, uint32_t gop,
                                uint32_t denoise, uint32_t matrix, double fps, uint32_t kbps)
{
  if (!width || !height || width > MAX_SIDE || height > MAX_SIDE ||
      (align_16(width) / 16) * (align_16(height) / 16) > MAX_MACROBLOCKS || gop > INT32_MAX || !(fps > 0))
  {
    return NULL;
  }

  hme_encoder *encoder = calloc(1, sizeof(*encoder));
  if (!encoder)
  {
    return NULL;
  }
  encoder->width = width;
  encoder->height = height;
  encoder->gop = gop;
  encoder->matrix = matrix;
  encoder->denoise = !!denoise;
  hme_encoder_rate(encoder, 0, 33, kbps, fps, 0);

  H264E_create_param_t param;
  memset(&param, 0, sizeof(param));
  param.width = (int)align_2(width);
  param.height = (int)align_2(height);
  param.gop = (int)gop;
  param.const_input_flag = 1;
  param.temporal_denoise_flag = (int)encoder->denoise;
  // One second of video, so key frames can spend what they need.
  param.vbv_size_bytes = (int)(clamp(kbps, 100, 800000) * 125u);
  param.macroblocks_per_second = (double)(align_16(width) / 16) * (align_16(height) / 16) * fps;
  param.vui_matrix = matrix == HME_MATRIX_BT601 ? 6 : 1;

  int persist_size = 0, scratch_size = 0;
  if (H264E_sizeof(&param, &persist_size, &scratch_size) == H264E_STATUS_SUCCESS)
  {
    encoder->persist = aligned((size_t)persist_size);
    encoder->scratch = aligned((size_t)scratch_size);
  }
  if (!encoder->persist || !encoder->scratch ||
      H264E_init(encoder->persist, &param) != H264E_STATUS_SUCCESS)
  {
    hme_encoder_destroy(encoder);
    return NULL;
  }
  return encoder;
}

void hme_encoder_destroy(hme_encoder *encoder)
{
  if (encoder)
  {
    free(encoder->persist);
    free(encoder->scratch);
    free(encoder->converted);
    free(encoder->input);
    free(encoder);
  }
}

void hme_encoder_rate(hme_encoder *encoder, uint32_t speed, uint32_t qp, uint32_t kbps, double fps, uint32_t nalu_bytes)
{
  encoder->speed = clamp(speed, 0, 10);
  encoder->qp = clamp(qp, 10, 51);
  encoder->kbps = clamp(kbps, 0, 800000);
  encoder->fps = fps > 0 ? fps : 30;
  encoder->nalu_bytes = clamp(nalu_bytes, 0, INT32_MAX / 8);
}

size_t hme_encoder_input_size(const hme_encoder *encoder, uint32_t format)
{
  const size_t pixels = (size_t)encoder->width * encoder->height;
  const size_t chroma = (size_t)(align_2(encoder->width) / 2) * (align_2(encoder->height) / 2);
  const uint32_t bytes = hme_pixel_bytes(format);
  return bytes ? pixels * bytes : pixels + 2 * chroma;
}

uint8_t *hme_encoder_input(hme_encoder *encoder, uint32_t format)
{
  const size_t size = hme_encoder_input_size(encoder, format);
  if (size > encoder->input_capacity)
  {
    free(encoder->input);
    encoder->input = aligned(size);
    encoder->input_capacity = encoder->input ? size : 0;
  }
  return encoder->input;
}

static void copy_plane(uint8_t *out, size_t out_stride, const uint8_t *in, size_t width, size_t height)
{
  for (size_t row = 0; row < height; ++row)
  {
    memcpy(out + row * out_stride, in + row * width, width);
  }
}

// minih264 writes every NAL into one buffer behind 4-byte start codes. Swapping each start
// code for a length yields the MP4 sample in place, with no copy.
static void on_nalu(const unsigned char *data, int size, void *token)
{
  hme_encoder *encoder = token;
  const uint32_t type = data[0] & 31;
  if (type == 7 || type == 8)
  {
    if (size > MAX_PARAMETER_SET)
    {
      encoder->failed = 1;
      return;
    }
    memcpy(type == 7 ? encoder->sps : encoder->pps, data, (size_t)size);
    *(type == 7 ? &encoder->sps_size : &encoder->pps_size) = (uint32_t)size;
    return;
  }
  uint8_t *prefix = (uint8_t *)data - 4;
  prefix[0] = (uint8_t)(size >> 24);
  prefix[1] = (uint8_t)(size >> 16);
  prefix[2] = (uint8_t)(size >> 8);
  prefix[3] = (uint8_t)size;
  if (!encoder->output_size)
  {
    encoder->output = prefix;
  }
  encoder->output_size += (uint32_t)size + 4;
}

void hme_encoder_begin_group(hme_encoder *encoder, uint32_t index)
{
  encoder->frame_in_group = 0;
  encoder->group = index;
}

// The planes inside one block of plane_size bytes.
static hme_planes planes_at(const hme_encoder *encoder, uint8_t *block, uint32_t rows)
{
  const size_t y_size = (size_t)align_16(encoder->width) * rows;
  return (hme_planes){block, block + y_size, block + y_size * 5 / 4, align_16(encoder->width), align_16(encoder->width) / 2};
}

static size_t plane_size(const hme_encoder *encoder, uint32_t rows)
{
  return (size_t)align_16(encoder->width) * rows * 3 / 2;
}

// Converts rows of the input, of which first is even, to the start of the planes. The last column and
// the last row of an odd size are repeated, as the planes of the encoder are always even.
static void convert(const hme_encoder *encoder, uint32_t format, uint32_t first, uint32_t rows, const hme_planes *planes)
{
  const uint32_t width = encoder->width, columns = align_2(width) / 2;
  const size_t pixels = (size_t)width * encoder->height, skipped = (size_t)width * first;
  if (hme_pixel_bytes(format))
  {
    hme_convert_rgb(encoder->input + skipped * hme_pixel_bytes(format), width, rows, format, encoder->matrix, planes);
    return;
  }
  copy_plane(planes->y, planes->y_stride, encoder->input + skipped, width, rows);
  for (uint32_t row = 0; row < rows && width % 2; ++row)
  {
    uint8_t *end = planes->y + (size_t)row * planes->y_stride + width;
    *end = end[-1];
  }
  if (rows % 2)
  {
    uint8_t *below = planes->y + (size_t)rows * planes->y_stride;
    memcpy(below, below - planes->y_stride, align_2(width));
  }
  const size_t chroma = (size_t)columns * (align_2(encoder->height) / 2), before = (size_t)columns * (first / 2);
  if (format == HME_FORMAT_NV12)
  {
    hme_split_nv12(encoder->input + pixels + before * 2, width, rows, planes);
    return;
  }
  copy_plane(planes->u, planes->uv_stride, encoder->input + pixels + before, columns, align_2(rows) / 2);
  copy_plane(planes->v, planes->uv_stride, encoder->input + pixels + chroma + before, columns, align_2(rows) / 2);
}

// Converts a row of macroblocks right before it is encoded, always to the same place, which stays in the cache.
static void on_row(int mb_y, H264E_io_yuv_t *input, void *token)
{
  const hme_encoder *encoder = token;
  const hme_planes planes = planes_at(encoder, encoder->converted, 16);
  const uint32_t first = (uint32_t)mb_y * 16, left = encoder->height - first;
  convert(encoder, encoder->converted_format, first, left < 16 ? left : 16, &planes);
  // Where a whole picture would start. That is outside of the buffer, so calculate with numbers and not with pointers.
  input->yuv[0] = (uint8_t *)((uintptr_t)planes.y - (size_t)first * planes.y_stride);
  input->yuv[1] = (uint8_t *)((uintptr_t)planes.u - (size_t)first / 2 * planes.uv_stride);
  input->yuv[2] = (uint8_t *)((uintptr_t)planes.v - (size_t)first / 2 * planes.uv_stride);
}

static int has_input(const hme_encoder *encoder, uint32_t format)
{
  return format < HME_FORMAT_COUNT && encoder->input_capacity >= hme_encoder_input_size(encoder, format);
}

static int32_t encode_planes(hme_encoder *encoder, hme_planes planes, int by_row);

int32_t hme_encoder_encode(hme_encoder *encoder, uint32_t format)
{
  if (!has_input(encoder, format))
  {
    return HME_ERROR_ARGUMENT;
  }
  if (format == HME_FORMAT_I420 && encoder->width % 16 == 0 && encoder->height % 2 == 0)
  {
    return encode_planes(encoder, planes_at(encoder, encoder->input, encoder->height), 0); // Already laid out as needed.
  }
  // The denoise filter needs the whole frame first.
  const uint32_t rows = encoder->denoise ? align_2(encoder->height) : 16;
  if (!encoder->converted)
  {
    encoder->converted = aligned(plane_size(encoder, rows));
    if (!encoder->converted)
    {
      return HME_ERROR_MEMORY;
    }
  }
  const hme_planes planes = planes_at(encoder, encoder->converted, rows);
  encoder->converted_format = format;
  if (encoder->denoise)
  {
    convert(encoder, format, 0, encoder->height, &planes);
  }
  return encode_planes(encoder, planes, !encoder->denoise);
}

uint8_t *hme_encoder_store(hme_encoder *encoder, uint32_t format)
{
  const uint32_t rows = align_2(encoder->height);
  uint8_t *stored = has_input(encoder, format) ? hme_alloc(plane_size(encoder, rows)) : NULL;
  if (stored)
  {
    const hme_planes planes = planes_at(encoder, stored, rows);
    convert(encoder, format, 0, encoder->height, &planes);
  }
  return stored;
}

int32_t hme_encoder_encode_stored(hme_encoder *encoder, const uint8_t *stored)
{
  return stored ? encode_planes(encoder, planes_at(encoder, (uint8_t *)stored, align_2(encoder->height)), 0) : HME_ERROR_ARGUMENT;
}

static int32_t encode_planes(hme_encoder *encoder, hme_planes planes, int by_row)
{
  if (encoder->gop && encoder->frame_in_group >= encoder->gop)
  {
    hme_encoder_begin_group(encoder, encoder->group + 1);
  }
  encoder->is_key = encoder->frame_in_group == 0;
  if (encoder->is_key)
  {
    H264E_begin_group(encoder->persist, (int)(encoder->group & 1), !encoder->kbps);
  }

  H264E_run_param_t run;
  memset(&run, 0, sizeof(run));
  run.frame_type = encoder->is_key ? H264E_FRAME_TYPE_KEY : H264E_FRAME_TYPE_P;
  run.encode_speed = (int)encoder->speed;
  run.desired_nalu_bytes = (int)encoder->nalu_bytes;
  if (encoder->kbps)
  {
    const double bytes = encoder->kbps * 125.0 / encoder->fps;
    run.desired_frame_bytes = bytes < 1 ? 1 : bytes > INT32_MAX / 128 ? INT32_MAX / 128 : (int)bytes;
    run.qp_min = 10;
    run.qp_max = 50;
  }
  else
  {
    run.qp_min = run.qp_max = (int)encoder->qp;
  }
  run.nalu_callback = on_nalu;
  run.nalu_callback_token = encoder;
  run.row_callback = by_row ? on_row : NULL;

  H264E_io_yuv_t frame = {
      {planes.y, planes.u, planes.v},
      {(int)planes.y_stride, (int)planes.uv_stride, (int)planes.uv_stride}};
  unsigned char *coded = NULL;
  int coded_size = 0;
  encoder->output = NULL;
  encoder->output_size = 0;
  encoder->failed = 0;
  if (H264E_encode(encoder->persist, encoder->scratch, &run, &frame, &coded, &coded_size) != H264E_STATUS_SUCCESS ||
      encoder->failed || !encoder->output_size)
  {
    return HME_ERROR_ENCODE;
  }
  ++encoder->frame_in_group;
  return (int32_t)encoder->output_size;
}

const uint8_t *hme_encoder_output(const hme_encoder *encoder) { return encoder->output; }
uint32_t hme_encoder_is_key(const hme_encoder *encoder) { return encoder->is_key; }
const uint8_t *hme_encoder_sps(const hme_encoder *encoder) { return encoder->sps; }
uint32_t hme_encoder_sps_size(const hme_encoder *encoder) { return encoder->sps_size; }
const uint8_t *hme_encoder_pps(const hme_encoder *encoder) { return encoder->pps; }
uint32_t hme_encoder_pps_size(const hme_encoder *encoder) { return encoder->pps_size; }
