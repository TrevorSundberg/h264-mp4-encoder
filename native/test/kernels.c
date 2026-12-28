// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Runs every minih264 kernel in plain C and in SIMD on the same random input and requires
// identical results, including the bytes around each destination.
#define HME_TEST_KERNELS
#define H264E_MAX_THREADS 0
#define H264E_SVC_API 0
#define MINIH264_IMPLEMENTATION
#include "../third_party/minih264/minih264e.h"
#include <stdlib.h>

#undef h264e_qpel_interpolate_chroma
#undef h264e_qpel_interpolate_luma
#undef h264e_qpel_average_wh_align
#undef h264e_deblock_chroma
#undef h264e_deblock_luma
#undef h264e_intra_predict_chroma
#undef h264e_intra_predict_16x16
#undef h264e_intra_choose_4x4
#undef h264e_bs_init_bits
#undef h264e_vlc_encode
#undef h264e_sad_mb_unlaign_8x8
#undef h264e_sad_mb_unlaign_wh
#undef h264e_copy_8x8
#undef h264e_copy_16x16
#undef h264e_copy_borders
#undef h264e_transform_add
#undef h264e_transform_sub_quant_dequant
#undef h264e_quant_luma_dc
#undef h264e_quant_chroma_dc
#undef h264e_denoise_run

#define STRIDE 64
#define SIZE (STRIDE * 64)
#define ROUNDS 3000

static uint64_t state = 0x9E3779B97F4A7C15u;
static uint32_t rnd(void)
{
  state ^= state << 13;
  state ^= state >> 7;
  state ^= state << 17;
  return (uint32_t)(state >> 32);
}
static int range(int low, int high) { return low + (int)(rnd() % (uint32_t)(high - low + 1)); }

static uint8_t source[SIZE] ALIGN2(16), other[SIZE] ALIGN2(16), out_c[SIZE] ALIGN2(16), out_v[SIZE] ALIGN2(16);

// Noise, smooth gradients and flat areas reach different branches.
static void fill(uint8_t *p, size_t size)
{
  const int kind = range(0, 3), base = range(0, 255), spread = kind == 0 ? 255 : kind == 1 ? 12 : kind == 2 ? 3 : 0;
  for (size_t i = 0; i < size; ++i)
  {
    const int v = base + range(-spread, spread) + (kind == 1 ? (int)(i % STRIDE) : 0);
    p[i] = (uint8_t)(v < 0 ? 0 : v > 255 ? 255 : v);
  }
}

static int failures;
static void check(const char *name, int ok, int detail)
{
  static const char *last;
  if (!ok)
  {
    ++failures;
    if (last != name)
    {
      printf("FAIL %s (%d)\n", name, detail);
      last = name;
    }
  }
}
#define SAME_OUTPUT(name, detail) check(name, !memcmp(out_c, out_v, SIZE), detail)
#define RESET() (fill(out_c, SIZE), memcpy(out_v, out_c, SIZE))

static void *zeros(int size)
{
  const size_t rounded = ((size_t)size + 63) & ~(size_t)63;
  void *block = aligned_alloc(64, rounded);
  return block ? memset(block, 0, rounded) : NULL;
}

// The motion search works on a whole encoder: 5x4 macroblocks with a random reference picture.
static h264e_enc_t *inter_encoder(void)
{
  H264E_create_param_t param;
  int persist = 0, scratch = 0;
  memset(&param, 0, sizeof(param));
  param.width = 80;
  param.height = 64;
  param.const_input_flag = 1;
  H264E_sizeof(&param, &persist, &scratch);
  h264e_enc_t *enc = zeros(persist);
  H264E_init(enc, &param);
  enc_alloc_scratch(enc, &param, zeros(scratch));
  enc->run_param.qp_min = 10;
  enc->run_param.qp_max = 51;
  return enc;
}

static int same_block(const pix_t *a, const pix_t *b, int w, int h)
{
  int same = 1;
  for (int y = 0; y < h; ++y)
  {
    same &= !memcmp(a + 16 * y, b + 16 * y, (size_t)w);
  }
  return same;
}

// A luma prediction for part of a macroblock in plain C
static void predict(const h264e_enc_t *enc, point_t mv, int x, int y, point_t wh, pix_t *out)
{
  const pix_t *ref = enc->ref.yuv[0] + ((mv.s.y >> 2) + y) * enc->ref.stride[0] + (mv.s.x >> 2) + x;
  h264e_qpel_interpolate_luma(ref, enc->ref.stride[0], out + 16 * y + x, wh, point(mv.s.x & 3, mv.s.y & 3));
}

static void check_inter(h264e_enc_t *enc)
{
  static const int sides[2] = {8, 16};
  const point_t mb = point(16, 16);
  pix_t *const inp = enc->scratch->mb_pix_inp;
  const int stride = enc->ref.stride[0];
  int c[4];

  for (int i = 0; i < 3; ++i)
  {
    fill(enc->ref.yuv[i], (size_t)(enc->frame.w * enc->frame.h) >> (i ? 2 : 0));
    h264e_copy_borders(enc->ref.yuv[i], enc->frame.w >> !!i, enc->frame.h >> !!i, i ? 8 : 16);
  }
  memset(enc->half.filled, 0, (size_t)(enc->frame.nmbx + 2) * (HME_HALF_ROWS / 16) * sizeof(uint16_t));
  rc_set_qp(enc, range(10, 51));
  memset(enc->scratch->memo, 0, sizeof(enc->scratch->memo));

  for (enc->mb.num = 0; enc->mb.num < enc->frame.nmb; ++enc->mb.num)
  {
    enc->mb.x = enc->mb.num % enc->frame.nmbx;
    enc->mb.y = enc->mb.num / enc->frame.nmbx;
    const rectangle_t limit = enc->frame.mv_limit, inner = enc->frame.mv_qpel_limit;
    const point_t whole = point(range(limit.tl.s.x / 4, limit.br.s.x / 4) * 4, range(limit.tl.s.y / 4, limit.br.s.y / 4) * 4);
    const point_t mv = point(range(inner.tl.s.x, inner.br.s.x), range(inner.tl.s.y, inner.br.s.y));

    // The input is a noisy prediction, so that searches move and find something
    predict(enc, mv, 0, 0, mb, inp);
    for (int i = 0, noise = range(0, 12); i < 256; ++i)
    {
      const int value = inp[i] + range(-noise, noise);
      inp[i] = (pix_t)MAX(0, MIN(255, value));
    }

    const point_t wh = point(sides[range(0, 1)], sides[range(0, 1)]);
    const int x = wh.s.x == 8 ? range(0, 1) * 8 : 0, y = wh.s.y == 8 ? range(0, 1) * 8 : 0;
    pix_t a[256] ALIGN2(16), b[256] ALIGN2(16);
    predict(enc, mv, 0, 0, mb, a);
    hme_predict(enc, mv, x, y, wh.s.x, wh.s.y, b);
    check("hme_predict", same_block(a + 16 * y + x, b + 16 * y + x, wh.s.x, wh.s.y), (mv.s.x & 3) + (mv.s.y & 3) * 4);

    const pix_t *ref = enc->ref.yuv[0] + (whole.s.y >> 2) * stride + (whole.s.x >> 2);
    const int sad = h264e_sad_mb_unlaign_8x8(ref, stride, inp, c);
    for (int again = 0; again < 2; ++again)
    {
      const uint64_t sads = hme_sads_at(enc, whole.s.x, whole.s.y);
      check("hme_sads_at", HME_LANE(sads, 0) == c[0] && HME_LANE(sads, 1) == c[1] && HME_LANE(sads, 2) == c[2] && HME_LANE(sads, 3) == c[3], again);
      check("hme_masked_sad", hme_masked_sad(sads, ~(uint64_t)0) == sad && hme_masked_sad(sads, 0xFFFF0000) == c[1], again);
    }
    check("hme_sad_at", hme_sad_at(enc, whole.s.x, whole.s.y) == sad, 0);

    int around[4] ALIGN2(16);
    hme_sad_neighbors(enc, whole.s.x, whole.s.y, around);
    check("hme_sad_neighbors", around[0] == h264e_sad_mb_unlaign_8x8(ref + 1, stride, inp, c) && around[1] == h264e_sad_mb_unlaign_8x8(ref - 1, stride, inp, c) &&
      around[2] == h264e_sad_mb_unlaign_8x8(ref + stride, stride, inp, c) && around[3] == h264e_sad_mb_unlaign_8x8(ref - stride, stride, inp, c), 0);

    // Whatever a search returns, its cost has to be that of its vector. The cost it starts from can be too high,
    // which must not make it go round in circles.
    for (int i = 0; i < 4; ++i)
    {
      hme_fraction_t fraction;
      const int lambda = g_lambda_mv_q4[enc->rc.qp];
      const point_t start = hme_clip_start(enc, whole, 0), pred = point(mv.s.x + range(-9, 9), mv.s.y + range(-9, 9));
      point_t found = start;
      const int first = (i & 2) * range(0, 500) + hme_masked_sad(hme_sads_at(enc, start.s.x, start.s.y), ~(uint64_t)0) +
        HME_MV_COST(bits_se(start.s.x - pred.s.x) + bits_se(start.s.y - pred.s.y));
      const int cost = hme_search_whole(enc, &found, pred, first, &fraction, i & 1);
      predict(enc, found, 0, 0, mb, a);
      check("hme_search", cost == first ? found.u32 == start.u32 : cost < first && cost == h264e_sad_mb_unlaign_8x8(a, 16, inp, c) +
        HME_MV_COST(bits_se(found.s.x - pred.s.x) + bits_se(found.s.y - pred.s.y)), i);
    }

    // Both chroma planes, in every partition
    enc->mb.type = range(-1, 3);
    enc->ptest = b;
    for (int i = 0; i < 4; ++i)
    {
      enc->mb.mv[i] = mv_sub(point(range(inner.tl.s.x, inner.br.s.x), range(inner.tl.s.y, inner.br.s.y)), point(enc->mb.x * 64, enc->mb.y * 64));
    }
    const int type = MAX(enc->mb.type, 0), w = type & 2 ? 4 : 8, h = type & 1 ? 4 : 8;
    interpolate_chroma(enc, mb_abs_mv(enc, enc->mb.mv[0]));
    for (int i = 0; i < 64 / (w * h); ++i)
    {
      const point_t v = mb_abs_mv(enc, enc->mb.mv[i]);
      const int px = w == 4 ? (i & 1) * 4 : 0, py = w == 4 ? (i >> 1) * 4 : i * 4;
      for (int plane = 1; plane < 3; ++plane)
      {
        const pix_t *from = enc->ref.yuv[plane] + ((v.s.y >> 3) + py) * enc->ref.stride[plane] + (v.s.x >> 3) + px;
        h264e_qpel_interpolate_chroma(from, enc->ref.stride[plane], a + 16 * py + px + 8 * (plane - 1), point(w, h), point(v.s.x & 7, v.s.y & 7));
      }
    }
    check("interpolate_chroma", same_block(a, b, 16, 8), enc->mb.type);
  }
}

int main(void)
{
  uint8_t *const at = source + STRIDE * 16 + 16, *const c = out_c + STRIDE * 16 + 16, *const v = out_v + STRIDE * 16 + 16;
  static const int sides[2] = {8, 16};

  h264e_enc_t *const inter = inter_encoder();

  for (int round = 0; round < ROUNDS; ++round)
  {
    fill(source, SIZE);
    fill(other, SIZE);
    if (round & 1)
    {
      for (size_t i = 0; i < SIZE; ++i)
      {
        other[i] = (uint8_t)((source[i] * 7 + other[i]) / 8);
      }
    }
    const point_t wh = point(sides[range(0, 1)], sides[range(0, 1)]);

    for (int d = 0; d < 16; ++d)
    {
      // Quarter positions average two predictions, which is only defined for whole macroblocks.
      const int unaligned = range(0, 15);
      const point_t block = d & 5 ? point(16, 16) : wh;
      RESET();
      h264e_qpel_interpolate_luma(at + unaligned, STRIDE, out_c, block, point(d & 3, d >> 2));
      h264e_qpel_interpolate_luma_sse2(at + unaligned, STRIDE, out_v, block, point(d & 3, d >> 2));
      SAME_OUTPUT("qpel_interpolate_luma", d);
    }
    const point_t eighth = point(range(0, 7), range(0, 7));
    const point_t half = point(wh.s.x / 2, wh.s.y / 2);
    RESET();
    h264e_qpel_interpolate_chroma(at + 3, STRIDE, out_c, half, eighth);
    h264e_qpel_interpolate_chroma_sse2(at + 3, STRIDE, out_v, half, eighth);
    SAME_OUTPUT("qpel_interpolate_chroma", eighth.s.x + eighth.s.y * 8);

    RESET();
    h264e_qpel_average_wh_align(source, other, out_c, wh);
    h264e_qpel_average_wh_align_sse2(source, other, out_v, wh);
    SAME_OUTPUT("qpel_average", wh.s.x);

    int sad_c[4], sad_v[4];
    check("sad_8x8", h264e_sad_mb_unlaign_8x8(at + 5, STRIDE, other, sad_c) == h264e_sad_mb_unlaign_8x8_sse2(at + 5, STRIDE, other, sad_v) && !memcmp(sad_c, sad_v, sizeof(sad_c)), 0);
    check("sad_wh", h264e_sad_mb_unlaign_wh(at + 5, STRIDE, other, wh) == h264e_sad_mb_unlaign_wh_sse2(at + 5, STRIDE, other, wh), wh.s.x * 100 + wh.s.y);

    RESET();
    h264e_copy_8x8(c, STRIDE, source);
    h264e_copy_8x8_sse2(v, STRIDE, source);
    SAME_OUTPUT("copy_8x8", 0);
    RESET();
    h264e_copy_16x16(c, STRIDE, source, STRIDE);
    h264e_copy_16x16_sse2(v, STRIDE, source, STRIDE);
    SAME_OUTPUT("copy_16x16", 0);
    for (int guard = 8; guard <= 16; guard += 8)
    {
      // The SIMD form rounds an 8 mod 16 width up, which only touches padding, so use multiples of 16.
      RESET();
      h264e_copy_borders(out_c + guard * STRIDE + guard, STRIDE - 2 * guard, 32, guard);
      h264e_copy_borders_sse2(out_v + guard * STRIDE + guard, STRIDE - 2 * guard, 32, guard);
      SAME_OUTPUT("copy_borders", guard);
    }

    // Deblocking, with parameters in the ranges the encoder derives from its tables.
    deblock_params_t par ALIGN2(16);
    for (int i = 0; i < 8; ++i)
    {
      const int intra = !(i & 3) && range(0, 1);
      uint32_t strength = 0;
      for (int b = 0; b < 4; ++b)
      {
        strength |= (uint32_t)(intra ? 4 : range(0, 3)) << (8 * b);
      }
      par.strength32[i] = strength;
    }
    for (int i = 0; i < 32; ++i)
    {
      par.tc0[i] = (uint8_t)range(0, 25);
    }
    for (int i = 0; i < 4; ++i)
    {
      par.alpha[i] = (uint8_t)(range(0, 9) ? range(4, 255) : 0);
      par.beta[i] = (uint8_t)range(2, 18);
    }
    RESET();
    h264e_deblock_luma(c, STRIDE, &par);
    h264e_deblock_luma_sse2(v, STRIDE, &par);
    SAME_OUTPUT("deblock_luma", 0);
    RESET();
    h264e_deblock_chroma(c, STRIDE, &par);
    h264e_deblock_chroma_sse2(v, STRIDE, &par);
    SAME_OUTPUT("deblock_chroma", 0);

    // Strengths of macroblocks with one vector, or intra. Neighbors are close to it, equal, or far away.
    {
      static const int types[5] = {-1, 0, 0, 5, 6};
      const int type = types[range(0, 4)], near = range(0, 3);
      const point_t mv = point(range(-8160, 8160), range(-32700, 32700));
      deblock_filter_t df;
      uint8_t nonzero[2] = {0, 0};
      int8_t row[2];
      uint32_t strength_c[8], strength_v[8];
      for (int i = 0; i < 24; ++i)
      {
        const int edge = i < 4 || i % 5 == 4;
        df.df_mv[i] = !edge || !range(0, 3) ? mv : near ? point(mv.s.x + range(-near - 1, near + 1), mv.s.y + range(-near - 1, near + 1)) : point(range(-8160, 8160), range(-32768, 32767));
      }
      row[0] = (int8_t)types[range(0, 9) ? 1 : 3];
      row[1] = (int8_t)types[range(0, 9) ? 1 : 3];
      df.nzflag = range(0, 2) ? 0 : rnd() & rnd() & 0xFFFFFF;
      df.mb_type = row;
      df.df_nzflag = nonzero;
      const int8_t above = row[1];
      df_strength(&df, type, 1, (uint8_t *)strength_c, 0);
      const uint8_t nonzero_c = nonzero[1];
      // The encoder sets only one vector of a macroblock that has only one.
      for (int i = 6; i < 24; ++i)
      {
        df.df_mv[i] = i % 5 == 4 ? df.df_mv[i] : point(range(-8160, 8160), 0);
      }
      row[1] = above;
      nonzero[1] = 0;
      if (!hme_strength(&df, type, 1, strength_v))
      {
        memset(strength_v, 0, sizeof(strength_v));
      }
      check("strength", !memcmp(strength_c, strength_v, sizeof(strength_c)) && nonzero_c == nonzero[1] && row[1] == type, type);
    }

    // Intra prediction.
    const pix_t *left = range(0, 3) ? source + 16 : NULL, *top = range(0, 3) ? source + STRIDE * 2 : NULL;
    for (int mode = 0; mode < 3; ++mode)
    {
      if ((mode == 0 && !top) || (mode == 1 && !left))
      {
        continue;
      }
      RESET();
      h264e_intra_predict_16x16(out_c, left, top, mode);
      h264e_intra_predict_16x16_sse2(out_v, left, top, mode);
      SAME_OUTPUT("intra_16x16", mode);
      RESET();
      h264e_intra_predict_chroma(out_c, left, top, mode);
      h264e_intra_predict_chroma_sse2(out_v, left, top, mode);
      SAME_OUTPUT("intra_chroma", mode);
    }
    const int avail = range(0, 15), mpred = range(-1, 8), penalty = range(0, 200);
    RESET();
    const int best_c = h264e_intra_choose_4x4(source, out_c, avail, other + 32, mpred, penalty);
    const int best_v = h264e_intra_choose_4x4_sse2(source, out_v, avail, other + 32, mpred, penalty);
    check("intra_4x4 mode", best_c == best_v, avail);
    SAME_OUTPUT("intra_4x4", avail);

    // Transform and quantization, using the encoder's own tables for a random QP.
    static h264e_enc_t enc;
    memset(&enc, 0, sizeof(enc));
    enc.run_param.qp_min = 10;
    enc.run_param.qp_max = 51;
    enc.slice.type = range(0, 1) ? SLICE_TYPE_P : SLICE_TYPE_I;
    rc_set_qp(&enc, range(10, 51));
    static const int modes[4] = {QDQ_MODE_INTER, QDQ_MODE_INTRA_16, QDQ_MODE_CHROMA, QDQ_MODE_INTRA_4};
    const int mode = modes[range(0, 3)], side = mode >> 1;
    struct
    {
      int16_t dc[16];
      quant_t q[17];
    } qc ALIGN2(16), qv ALIGN2(16);
    memset(&qc, 0, sizeof(qc));
    memset(&qv, 0, sizeof(qv));
    const uint16_t *qdat = enc.rc.qdat[mode == QDQ_MODE_CHROMA];
    const int mask_c = h264e_transform_sub_quant_dequant(source, other, 16, mode, qc.q, qdat);
    const int mask_v = h264e_transform_sub_quant_dequant_sse2(source, other, 16, mode, qv.q, qdat);
    check("transform mask", mask_c == mask_v, mode);
    // dq of an all-zero block is never read, so only compare blocks that are coded.
    for (int i = 0; i < side * side; ++i)
    {
      const int coded = mask_c >> (side * side - 1 - i) & 1;
      check("transform qv", !coded || !memcmp(qc.q[i].qv + (mode & 1), qv.q[i].qv + (mode & 1), 32 - 2 * (mode & 1)), mode);
      check("transform dq", !coded || !memcmp(qc.q[i].dq + (mode & 1), qv.q[i].dq + (mode & 1), 32 - 2 * (mode & 1)), mode);
    }
    check("transform dc", !(mode & 1) || !memcmp(qc.dc, qv.dc, sizeof(qc.dc)), mode);

    int16_t dc_c[16] ALIGN2(16) = {0}, dc_v[16] ALIGN2(16) = {0};
    if (mode == QDQ_MODE_INTRA_16)
    {
      h264e_quant_luma_dc(qc.q, dc_c, qdat);
      h264e_quant_luma_dc_sse2(qv.q, dc_v, qdat);
      check("luma_dc", !memcmp(dc_c, dc_v, sizeof(dc_c)), 0);
    }
    if (mode == QDQ_MODE_CHROMA)
    {
      check("chroma_dc flag", h264e_quant_chroma_dc(qc.q, dc_c, qdat) == h264e_quant_chroma_dc_sse2(qv.q, dc_v, qdat), 0);
      check("chroma_dc", !memcmp(dc_c, dc_v, sizeof(dc_c)), 0);
    }
    qv = qc;
    RESET();
    const int32_t add_mask = (int32_t)((uint32_t)mask_c << (32 - side * side));
    h264e_transform_add(c, STRIDE, other, qc.q, side, add_mask);
    h264e_transform_add_sse2(v, STRIDE, other, qv.q, side, add_mask);
    SAME_OUTPUT("transform_add", mode);

    // Chroma planes that the encoder does not transform must quantize to zero.
    {
      const uint8_t *const planes[2] = {source, source + 8};
      const int busy = hme_chroma_busy(planes, 16, 16, other, enc.rc.qdat[1]);
      for (int k = 0; k < 2; ++k)
      {
        const int coded = h264e_transform_sub_quant_dequant(planes[k], other + 8 * k, 16, QDQ_MODE_CHROMA, qc.q, enc.rc.qdat[1]);
        check("chroma busy", h264e_quant_chroma_dc(qc.q, dc_c, enc.rc.qdat[1]) | coded ? busy >> k & 1 : 1, k);
      }
    }

    // Entropy coding of sparse and dense blocks.
    static const int counts[3] = {4, 15, 16}, sizes[4] = {1, 1, 3, 2000};
    const int count = counts[range(0, 2)], density = range(0, 10), size = sizes[range(0, 3)];
    int16_t coefficients[2][16] ALIGN2(16);
    for (int i = 0; i < 16; ++i)
    {
      coefficients[0][i] = (int16_t)(range(0, 10) < density ? range(-size, size) : 0);
    }
    if (count == 15)
    {
      coefficients[0][0] = 0;
    }
    memcpy(coefficients[1], coefficients[0], 32);
    uint8_t nz_c[3] = {(uint8_t)range(0, 16), 0, (uint8_t)(range(0, 3) ? range(0, 16) : NNZ_NA)}, nz_v[3];
    memcpy(nz_v, nz_c, 3);
    bs_t bs_c, bs_v;
    memset(out_c, 0, 512);
    memset(out_v, 0, 256);
    h264e_bs_init_bits(&bs_c, out_c);
    h264e_bs_init_bits_sse2(&bs_v, out_v);
    h264e_vlc_encode(&bs_c, coefficients[0], count, nz_c + 1);
    h264e_vlc_encode_sse2(&bs_v, coefficients[1], count, nz_v + 1);
    check("vlc", bs_c.buf - bs_c.origin == bs_v.buf - bs_v.origin && bs_c.shift == bs_v.shift && bs_c.cache == bs_v.cache && !memcmp(out_c, out_v, 256) && nz_c[1] == nz_v[1], count);
    // The same block four times, with its shortcuts. A DC coefficient that is not part of the block is ignored.
    memset(out_v, 0, 512);
    h264e_bs_init_bits_sse2(&bs_v, out_v);
    hme_writer_t writer = hme_writer_open(&bs_v);
    if (count == 15)
    {
      coefficients[1][0] = (int16_t)range(-2, 2);
    }
    for (int i = 0; i < 4; ++i)
    {
      if (i)
      {
        h264e_vlc_encode(&bs_c, coefficients[0], count, nz_c + 1);
      }
      hme_vlc_block(&writer, coefficients[1], count, nz_v + 1);
    }
    hme_writer_close(&writer, &bs_v);
    check("vlc block", bs_c.buf - bs_c.origin == bs_v.buf - bs_v.origin && bs_c.shift == bs_v.shift && bs_c.cache == bs_v.cache && !memcmp(out_c, out_v, 512) && nz_c[1] == nz_v[1], count);

    if (!(round & 15))
    {
      check_inter(inter);
      static uint8_t previous[2][SIZE] ALIGN2(16);
      fill(previous[0], SIZE);
      memcpy(previous[1], previous[0], SIZE);
      h264e_denoise_run(source, previous[0], 48, 40, STRIDE, STRIDE);
      h264e_denoise_run_sse2(source, previous[1], 48, 40, STRIDE, STRIDE);
      check("denoise", !memcmp(previous[0], previous[1], SIZE), 0);
    }
  }
  free(inter->scratch); // The first thing in its block
  free(inter);
  printf(failures ? "%d mismatches\n" : "all kernels match\n", failures);
  return !!failures;
}
