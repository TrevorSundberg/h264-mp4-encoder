// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// The subset of SSE2 used by minih264, expressed directly in wasm_simd128.h.
// clang ships no <emmintrin.h> for wasm32, and this keeps the encoder free of any
// other toolchain's compatibility headers. Every function is a one-to-one semantic
// match for the Intel intrinsic of the same name unless a comment says otherwise.
#pragma once
#include <stdint.h>
#include <wasm_simd128.h>

typedef v128_t __m128i;
typedef v128_t __m128;

#define HME_SSE static __inline__ __attribute__((__always_inline__, __nodebug__, __unused__))

// Loads and stores. WebAssembly has no alignment faults, so the aligned forms only add a hint.
HME_SSE __m128i _mm_load_si128(const __m128i *p) { return wasm_v128_load(p); }
HME_SSE __m128i _mm_loadu_si128(const __m128i *p) { return wasm_v128_load(p); }
HME_SSE __m128i _mm_loadl_epi64(const __m128i *p) { return wasm_v128_load64_zero(p); }
HME_SSE void _mm_store_si128(__m128i *p, __m128i a) { wasm_v128_store(p, a); }
HME_SSE void _mm_storeu_si128(__m128i *p, __m128i a) { wasm_v128_store(p, a); }
HME_SSE void _mm_storel_epi64(__m128i *p, __m128i a) { wasm_v128_store64_lane(p, a, 0); }

// Constants and scalar moves.
HME_SSE __m128i _mm_setzero_si128(void) { return wasm_i64x2_const_splat(0); }
HME_SSE __m128i _mm_set1_epi8(char a) { return wasm_i8x16_splat(a); }
HME_SSE __m128i _mm_set1_epi16(short a) { return wasm_i16x8_splat(a); }
HME_SSE __m128i _mm_set1_epi32(int a) { return wasm_i32x4_splat(a); }
HME_SSE __m128i _mm_cvtsi32_si128(int a) { return wasm_i32x4_replace_lane(wasm_i64x2_const_splat(0), 0, a); }
HME_SSE int _mm_cvtsi128_si32(__m128i a) { return wasm_i32x4_extract_lane(a, 0); }

// Bitwise.
HME_SSE __m128i _mm_and_si128(__m128i a, __m128i b) { return wasm_v128_and(a, b); }
HME_SSE __m128i _mm_or_si128(__m128i a, __m128i b) { return wasm_v128_or(a, b); }
HME_SSE __m128i _mm_xor_si128(__m128i a, __m128i b) { return wasm_v128_xor(a, b); }
HME_SSE __m128i _mm_andnot_si128(__m128i a, __m128i b) { return wasm_v128_andnot(b, a); } // SSE inverts the first operand.

// 8-bit lanes.
HME_SSE __m128i _mm_sub_epi8(__m128i a, __m128i b) { return wasm_i8x16_sub(a, b); }
HME_SSE __m128i _mm_adds_epu8(__m128i a, __m128i b) { return wasm_u8x16_add_sat(a, b); }
HME_SSE __m128i _mm_subs_epu8(__m128i a, __m128i b) { return wasm_u8x16_sub_sat(a, b); }
HME_SSE __m128i _mm_avg_epu8(__m128i a, __m128i b) { return wasm_u8x16_avgr(a, b); }
HME_SSE __m128i _mm_min_epu8(__m128i a, __m128i b) { return wasm_u8x16_min(a, b); }
HME_SSE __m128i _mm_max_epu8(__m128i a, __m128i b) { return wasm_u8x16_max(a, b); }
HME_SSE __m128i _mm_cmpeq_epi8(__m128i a, __m128i b) { return wasm_i8x16_eq(a, b); }
HME_SSE __m128i _mm_cmpgt_epi8(__m128i a, __m128i b) { return wasm_i8x16_gt(a, b); }

// 16-bit lanes.
HME_SSE __m128i _mm_add_epi16(__m128i a, __m128i b) { return wasm_i16x8_add(a, b); }
HME_SSE __m128i _mm_sub_epi16(__m128i a, __m128i b) { return wasm_i16x8_sub(a, b); }
HME_SSE __m128i _mm_adds_epu16(__m128i a, __m128i b) { return wasm_u16x8_add_sat(a, b); }
HME_SSE __m128i _mm_subs_epu16(__m128i a, __m128i b) { return wasm_u16x8_sub_sat(a, b); }
HME_SSE __m128i _mm_mullo_epi16(__m128i a, __m128i b) { return wasm_i16x8_mul(a, b); }
HME_SSE __m128i _mm_mulhi_epu16(__m128i a, __m128i b)
{
  const v128_t lo = wasm_u32x4_extmul_low_u16x8(a, b);
  const v128_t hi = wasm_u32x4_extmul_high_u16x8(a, b);
  return wasm_i16x8_shuffle(lo, hi, 1, 3, 5, 7, 9, 11, 13, 15);
}
HME_SSE __m128i _mm_avg_epu16(__m128i a, __m128i b) { return wasm_u16x8_avgr(a, b); }
HME_SSE __m128i _mm_min_epi16(__m128i a, __m128i b) { return wasm_i16x8_min(a, b); }
HME_SSE __m128i _mm_max_epi16(__m128i a, __m128i b) { return wasm_i16x8_max(a, b); }
HME_SSE __m128i _mm_cmpgt_epi16(__m128i a, __m128i b) { return wasm_i16x8_gt(a, b); }
HME_SSE __m128i _mm_cmplt_epi16(__m128i a, __m128i b) { return wasm_i16x8_lt(a, b); }

// 32 and 64-bit lanes.
HME_SSE __m128i _mm_sub_epi32(__m128i a, __m128i b) { return wasm_i32x4_sub(a, b); }
HME_SSE __m128i _mm_add_epi64(__m128i a, __m128i b) { return wasm_i64x2_add(a, b); }
HME_SSE __m128i _mm_mul_epu32(__m128i a, __m128i b)
{
  const v128_t mask = wasm_i64x2_const_splat(0xFFFFFFFF);
  return wasm_i64x2_mul(wasm_v128_and(a, mask), wasm_v128_and(b, mask));
}

// Shifts. SSE yields 0 (or the sign) for counts past the lane width while wasm wraps the
// count, so these are macros over constants that are always in range in minih264.
#define _mm_slli_epi16(a, n) wasm_i16x8_shl((a), (n))
#define _mm_srli_epi16(a, n) wasm_u16x8_shr((a), (n))
#define _mm_srai_epi16(a, n) wasm_i16x8_shr((a), (n))
#define _mm_slli_epi32(a, n) wasm_i32x4_shl((a), (n))
#define _mm_srli_epi32(a, n) wasm_u32x4_shr((a), (n))
#define _mm_srai_epi32(a, n) wasm_i32x4_shr((a), (n))
#define HME_BYTE(n, i) (((n) + (i)) > 31 ? 31 : ((n) + (i)))
#define _mm_srli_si128(a, n)                                                               \
  wasm_i8x16_shuffle((a), wasm_i64x2_const_splat(0),                                       \
                     HME_BYTE(n, 0), HME_BYTE(n, 1), HME_BYTE(n, 2), HME_BYTE(n, 3),       \
                     HME_BYTE(n, 4), HME_BYTE(n, 5), HME_BYTE(n, 6), HME_BYTE(n, 7),       \
                     HME_BYTE(n, 8), HME_BYTE(n, 9), HME_BYTE(n, 10), HME_BYTE(n, 11),     \
                     HME_BYTE(n, 12), HME_BYTE(n, 13), HME_BYTE(n, 14), HME_BYTE(n, 15))

// Packs, unpacks and shuffles.
HME_SSE __m128i _mm_packus_epi16(__m128i a, __m128i b) { return wasm_u8x16_narrow_i16x8(a, b); }
HME_SSE __m128i _mm_packs_epi32(__m128i a, __m128i b) { return wasm_i16x8_narrow_i32x4(a, b); }
HME_SSE __m128i _mm_unpacklo_epi8(__m128i a, __m128i b)
{
  return wasm_i8x16_shuffle(a, b, 0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23);
}
HME_SSE __m128i _mm_unpacklo_epi16(__m128i a, __m128i b) { return wasm_i16x8_shuffle(a, b, 0, 8, 1, 9, 2, 10, 3, 11); }
HME_SSE __m128i _mm_unpackhi_epi16(__m128i a, __m128i b) { return wasm_i16x8_shuffle(a, b, 4, 12, 5, 13, 6, 14, 7, 15); }
HME_SSE __m128i _mm_unpacklo_epi32(__m128i a, __m128i b) { return wasm_i32x4_shuffle(a, b, 0, 4, 1, 5); }
HME_SSE __m128i _mm_unpackhi_epi32(__m128i a, __m128i b) { return wasm_i32x4_shuffle(a, b, 2, 6, 3, 7); }
HME_SSE __m128i _mm_unpacklo_epi64(__m128i a, __m128i b) { return wasm_i64x2_shuffle(a, b, 0, 2); }
HME_SSE __m128i _mm_unpackhi_epi64(__m128i a, __m128i b) { return wasm_i64x2_shuffle(a, b, 1, 3); }
// The operand is evaluated once: minih264 passes expressions such as *left++.
#define _mm_shuffle_epi32(a, m)                                                          \
  __extension__({                                                                        \
    const v128_t hme_v = (a);                                                            \
    wasm_i32x4_shuffle(hme_v, hme_v, (m) & 3, ((m) >> 2) & 3, ((m) >> 4) & 3, ((m) >> 6) & 3); \
  })

// Float lanes (only the denoiser uses these).
HME_SSE __m128 _mm_mul_ps(__m128 a, __m128 b) { return wasm_f32x4_mul(a, b); }
HME_SSE __m128 _mm_cvtepi32_ps(__m128i a) { return wasm_f32x4_convert_i32x4(a); }
HME_SSE __m128i _mm_castps_si128(__m128 a) { return a; }

// Sum of absolute differences of each 8-byte half, zero-extended to 64 bits.
HME_SSE __m128i _mm_sad_epu8(__m128i a, __m128i b)
{
  const v128_t diff = wasm_v128_or(wasm_u8x16_sub_sat(a, b), wasm_u8x16_sub_sat(b, a));
  const v128_t sum = wasm_u32x4_extadd_pairwise_u16x8(wasm_u16x8_extadd_pairwise_u8x16(diff));
  return wasm_v128_and(wasm_i64x2_add(sum, wasm_u64x2_shr(sum, 32)), wasm_i64x2_const_splat(0xFFFFFFFF));
}
