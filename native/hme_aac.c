// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// An AAC-LC encoder (ISO/IEC 14496-3).
//
// A model of hearing gives every band of every frame a weight: how much an error there is heard. It comes from the
// loudness of the band and its neighbors, from how tonal the band is, and from how the sound changes within the
// window, as noise is spread over all of it. The weights also decide between one long and eight short blocks, between
// left and right and half their sum and difference, and whether a filter should shape the noise in time (TNS), or
// noise may take the place of a band (PNS): whatever needs the fewest bits for the same audible error.
//
// Then one number, lambda, says how much error a bit is worth. For a given lambda, dynamic programming finds the
// scalefactors with the smallest sum of weighted errors and bits, with coefficients that are quantized as a trial, and
// the codebooks after that. Lambda follows the loudness of the sound slowly, so that the quality stays even. The
// reservoir of bits that the format has takes up the difference, and only where it does not suffice is lambda searched
// for a single frame.
//
// Spectra have a full scale of 1 for a sample of 1, as they come from hme_mdct_forward. The format has 16 bits and
// another factor of 2, so the step of 1 belongs to the scalefactor SCALE_ONE.
#include "hme_audio.h"

#include <math.h>
#include <stdlib.h>
#include <string.h>

enum
{
  LONG = HME_AAC_FRAME,
  SHORT = 128,
  WINDOWS = 8,
  MAX_LONG_BANDS = 52,  // One more than there are, for the end of the last and SIMD
  MAX_SHORT_BANDS = 16, // The same, for SIMD
  MAX_UNITS = WINDOWS * MAX_SHORT_BANDS,
  BOOKS = 12,
  MAX_CODE_LENGTH = 19,
  MAX_ORDER = 12,
  NOISE_BOOK = 13,
  ALL_BOOKS = 14,
  SLOTS = 24,          // Short spectra that are known of the past and the future, 8 for each frame
  SCALES = 32,         // Trials that are kept for each unit
  SCALE_ONE = 164,     // The scalefactor whose step is 1
  UNUSABLE = 1 << 20,  // The bits of a book that does not have the values
  NEVER = 64,          // The same for a single code: more bits than any has
};

// Shapes of the window. Between long and short blocks there is one with a short half.
enum
{
  ONLY_LONG,
  LONG_START,
  EIGHT_SHORT,
  LONG_STOP,
  SEQUENCES,
};

// Kinds of elements
enum
{
  SINGLE = 0,
  PAIR = 1,
  LOW_FREQUENCIES = 3,
  END = 7,
};

// ---------------------------------------------------------------------------------------
// Tables of the standard
// ---------------------------------------------------------------------------------------

// The Huffman codes are canonical: among the symbols in the order of their codes, no code is shorter
// than the one before, and each is the next free one. So the number of codes of every length and that
// order are all there is to store. The last book is the one of the scalefactors.
static const uint8_t code_counts[BOOKS][MAX_CODE_LENGTH] = {
  {1, 0, 0, 0, 8, 0, 24, 0, 24, 8, 16}, // 1
  {0, 0, 1, 1, 7, 24, 15, 19, 14},
  {1, 0, 0, 4, 2, 6, 3, 5, 15, 15, 8, 9, 3, 3, 5, 2},
  {0, 0, 0, 10, 6, 0, 9, 21, 8, 14, 11, 2},
  {1, 0, 0, 4, 4, 0, 4, 12, 12, 12, 18, 10, 4},
  {0, 0, 0, 9, 0, 16, 13, 8, 23, 8, 4},
  {1, 0, 2, 1, 0, 4, 5, 10, 14, 15, 8, 4},
  {0, 0, 1, 5, 7, 10, 14, 15, 8, 4},
  {1, 0, 2, 1, 0, 4, 3, 8, 11, 20, 31, 38, 32, 14, 4},
  {0, 0, 0, 3, 8, 14, 17, 25, 31, 41, 22, 8},
  {0, 0, 0, 2, 6, 7, 16, 59, 55, 95, 43, 6}, // 11
  {1, 0, 1, 3, 2, 4, 3, 5, 4, 6, 6, 6, 5, 8, 4, 7, 3, 7, 46}, // Scalefactors
};

// Books 1 to 10 and that of the scalefactors, one after the other.
static const uint8_t code_order[] = {
  // Book 1
  40, 67, 13, 39, 49, 41, 37, 43, 31, 58, 22, 38, 46, 34, 42, 76, 36, 4, 28, 64, 48, 16, 44, 70, 32, 52, 50, 10, 68,
  12, 66, 14, 30, 73, 19, 61, 51, 47, 35, 33, 55, 65, 45, 25, 15, 7, 29, 59, 57, 21, 1, 27, 53, 69, 77, 23, 79, 5, 9,
  75, 63, 11, 3, 17, 71, 60, 20, 24, 56, 80, 8, 72, 6, 0, 74, 62, 26, 18, 2, 54, 78,
  // Book 2
  40, 67, 13, 41, 37, 39, 31, 43, 49, 34, 22, 46, 42, 48, 38, 12, 58, 64, 4, 36, 70, 68, 32, 16, 50, 28, 14, 30, 10,
  76, 52, 44, 66, 47, 65, 19, 33, 61, 75, 71, 25, 29, 79, 15, 1, 11, 55, 73, 59, 21, 7, 17, 5, 3, 27, 69, 63, 45, 53,
  23, 9, 51, 57, 35, 77, 60, 20, 56, 0, 24, 26, 80, 6, 62, 18, 8, 72, 54, 2, 74, 78,
  // Book 3
  0, 27, 1, 9, 3, 36, 4, 12, 10, 30, 13, 28, 39, 40, 31, 37, 54, 2, 5, 63, 48, 7, 16, 45, 14, 66, 6, 21, 15, 18, 11,
  57, 49, 22, 42, 43, 46, 33, 34, 19, 67, 41, 64, 32, 8, 17, 75, 51, 29, 55, 25, 72, 52, 38, 58, 44, 76, 24, 23, 35,
  73, 69, 78, 26, 79, 70, 50, 53, 20, 60, 47, 61, 68, 65, 80, 77, 71, 59, 56, 74, 62,
  // Book 4
  40, 13, 37, 39, 31, 27, 36, 0, 4, 30, 28, 12, 1, 10, 3, 9, 67, 43, 49, 41, 66, 64, 48, 58, 16, 14, 42, 22, 32, 46,
  38, 34, 63, 57, 45, 55, 11, 21, 5, 15, 19, 29, 7, 33, 54, 2, 18, 6, 52, 76, 70, 44, 50, 68, 51, 75, 69, 25, 17, 73,
  23, 61, 35, 79, 47, 59, 65, 53, 71, 77, 24, 72, 8, 60, 20, 56, 80, 26, 78, 74, 62,
  // Book 5
  40, 31, 49, 41, 39, 48, 32, 30, 50, 22, 42, 58, 38, 21, 59, 29, 51, 23, 57, 33, 47, 13, 67, 37, 43, 12, 52, 68, 28,
  14, 66, 46, 34, 24, 60, 20, 56, 11, 65, 25, 55, 69, 61, 15, 19, 36, 4, 77, 76, 3, 44, 75, 27, 53, 35, 5, 45, 64, 10,
  16, 26, 2, 78, 54, 62, 70, 6, 18, 74, 63, 1, 7, 71, 17, 79, 73, 9, 72, 8, 80, 0,
  // Book 6
  40, 49, 39, 41, 31, 50, 32, 48, 30, 57, 59, 23, 21, 22, 33, 58, 47, 51, 38, 29, 42, 56, 24, 20, 60, 14, 68, 66, 34,
  12, 52, 46, 28, 67, 13, 37, 43, 69, 11, 25, 61, 65, 55, 19, 15, 70, 64, 10, 16, 45, 27, 77, 5, 3, 53, 75, 35, 36, 6,
  2, 62, 18, 4, 78, 74, 26, 76, 54, 44, 9, 17, 63, 73, 71, 79, 7, 1, 80, 8, 0, 72,
  // Book 7
  0, 8, 1, 9, 17, 10, 16, 2, 25, 11, 18, 24, 3, 19, 26, 12, 33, 13, 41, 27, 20, 4, 32, 34, 21, 42, 5, 49, 40, 14, 35,
  29, 28, 43, 22, 50, 15, 30, 6, 48, 36, 57, 37, 58, 44, 51, 23, 59, 52, 45, 38, 31, 56, 7, 53, 46, 60, 39, 47, 61,
  62, 54, 55, 63,
  // Book 8
  9, 17, 8, 10, 1, 18, 0, 16, 2, 25, 11, 26, 19, 27, 33, 12, 34, 20, 24, 3, 35, 28, 42, 41, 21, 13, 43, 29, 36, 44, 4,
  37, 32, 22, 50, 49, 14, 30, 51, 45, 40, 52, 5, 38, 57, 58, 23, 53, 59, 15, 46, 31, 54, 60, 48, 39, 6, 61, 62, 55,
  47, 56, 7, 63,
  // Book 9
  0, 13, 1, 14, 27, 15, 26, 2, 40, 28, 16, 39, 3, 29, 41, 17, 53, 30, 18, 54, 42, 4, 52, 66, 31, 19, 43, 67, 79, 55,
  5, 32, 65, 20, 44, 21, 105, 56, 68, 80, 92, 6, 106, 34, 45, 33, 57, 118, 22, 93, 78, 69, 81, 107, 7, 119, 47, 58,
  46, 8, 131, 82, 35, 70, 104, 91, 94, 132, 120, 108, 23, 95, 83, 71, 60, 59, 48, 144, 73, 117, 109, 133, 36, 9, 145,
  121, 84, 157, 61, 110, 24, 122, 134, 72, 96, 37, 25, 158, 146, 49, 74, 85, 111, 147, 10, 97, 159, 130, 135, 62, 86,
  38, 123, 124, 63, 143, 87, 50, 75, 112, 99, 161, 51, 148, 98, 160, 149, 136, 64, 100, 76, 11, 162, 88, 156, 137, 77,
  101, 125, 12, 150, 113, 126, 138, 102, 163, 89, 115, 151, 103, 90, 114, 139, 116, 127, 128, 129, 141, 165, 140, 152,
  164, 153, 166, 167, 142, 154, 155, 168,
  // Book 10
  14, 15, 27, 28, 13, 1, 16, 41, 40, 29, 42, 26, 2, 30, 54, 17, 53, 0, 55, 43, 39, 3, 56, 31, 67, 18, 66, 68, 44, 69,
  57, 80, 32, 81, 52, 79, 4, 19, 45, 70, 82, 58, 83, 93, 46, 33, 71, 106, 94, 65, 92, 5, 105, 20, 107, 95, 59, 34, 84,
  96, 21, 47, 108, 60, 72, 109, 73, 97, 85, 119, 78, 86, 120, 48, 118, 35, 6, 110, 121, 61, 132, 22, 98, 111, 122, 99,
  133, 74, 134, 36, 131, 49, 123, 87, 104, 62, 91, 145, 100, 146, 136, 23, 144, 124, 7, 112, 135, 50, 75, 113, 148, 8,
  147, 37, 101, 88, 137, 63, 24, 158, 125, 159, 149, 76, 160, 150, 161, 51, 89, 117, 138, 130, 157, 9, 64, 126, 162,
  38, 114, 127, 25, 151, 163, 102, 77, 90, 139, 115, 164, 10, 103, 143, 140, 152, 153, 11, 154, 128, 141, 156, 116,
  165, 142, 129, 155, 167, 12, 166, 168,
  // Scalefactors
  60, 59, 61, 58, 62, 57, 63, 56, 64, 55, 65, 66, 54, 67, 53, 68, 52, 69, 51, 70, 50, 49, 71, 72, 48, 73, 47, 74, 46,
  76, 75, 77, 78, 45, 43, 44, 79, 42, 41, 80, 40, 81, 39, 82, 38, 83, 37, 35, 85, 33, 36, 34, 84, 32, 87, 89, 30, 31,
  86, 29, 26, 27, 28, 24, 88, 25, 22, 23, 90, 21, 19, 3, 1, 2, 0, 98, 99, 100, 101, 102, 117, 97, 91, 92, 93, 94, 95,
  96, 104, 111, 112, 113, 114, 115, 116, 110, 105, 106, 107, 108, 109, 118, 6, 8, 9, 10, 5, 103, 120, 119, 4, 7, 15,
  16, 18, 20, 17, 11, 12, 14, 13,
};

static const uint16_t code_order_11[] = {
  0, 18, 288, 17, 1, 35, 19, 36, 20, 52, 53, 34, 37, 2, 54, 69, 21, 70, 38, 71, 55, 51, 3, 86, 87, 39, 72, 22, 88, 56,
  89, 73, 104, 40, 103, 105, 57, 23, 84, 67, 277, 275, 276, 106, 278, 68, 74, 4, 50, 90, 101, 279, 274, 280, 41, 121,
  58, 107, 91, 118, 282, 122, 120, 281, 135, 33, 24, 75, 283, 123, 284, 152, 273, 108, 169, 42, 92, 186, 285, 139,
  138, 59, 85, 286, 203, 124, 76, 109, 125, 5, 140, 287, 220, 25, 137, 254, 93, 237, 60, 141, 126, 43, 142, 155, 156,
  271, 77, 110, 102, 157, 94, 143, 127, 26, 173, 6, 172, 154, 158, 78, 44, 159, 61, 111, 174, 144, 175, 160, 190, 27,
  119, 176, 128, 62, 95, 171, 79, 189, 223, 112, 224, 45, 272, 96, 192, 191, 161, 129, 145, 16, 81, 7, 64, 193, 222,
  225, 207, 47, 226, 146, 113, 178, 177, 240, 208, 28, 80, 188, 63, 30, 206, 130, 65, 97, 98, 242, 82, 194, 241, 209,
  227, 210, 136, 195, 46, 162, 243, 115, 180, 257, 147, 163, 244, 179, 99, 196, 239, 48, 114, 29, 229, 8, 228, 131,
  211, 132, 258, 205, 116, 49, 260, 259, 31, 164, 83, 245, 149, 230, 148, 100, 66, 181, 197, 212, 261, 262, 150, 256,
  133, 153, 9, 166, 165, 213, 246, 183, 247, 214, 117, 134, 167, 263, 198, 201, 32, 182, 184, 232, 231, 200, 199, 151,
  249, 233, 217, 264, 248, 170, 215, 168, 10, 216, 187, 218, 185, 234, 13, 250, 265, 266, 202, 251, 221, 11, 235, 267,
  268, 219, 238, 252, 236, 204, 253, 14, 12, 269, 255, 15, 270,
};

// Widths of the scalefactor bands in units of 4 coefficients, one set after the other. Zeros end a set.
static const uint8_t long_widths[] = {
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 4, 4, 6, 7, 9, 11, 16, 16, 16, 16, 16, 16,
  16, 16, 16, 16, 16, 0,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 5, 6, 6, 7, 9, 10, 10, 10, 10, 10, 10, 10,
  10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 0,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8,
  8, 8, 8, 8, 8, 8, 8, 8, 8, 24, 0,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8,
  8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 8, 0,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 5, 5, 6, 6, 7, 7, 8, 9, 9, 10,
  11, 12, 13, 13, 16, 16, 16, 16, 16, 0,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 6, 6, 7, 7, 8, 9, 10, 10, 11, 12,
  13, 14, 15, 16, 16, 16, 0,
  3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5, 6, 6, 6, 7, 7, 8, 9, 9, 10, 11, 12, 13, 14,
  15, 16, 20, 0,
};

static const uint8_t short_widths[] = {
  1, 1, 1, 1, 1, 1, 2, 2, 2, 4, 7, 9, 0,
  1, 1, 1, 1, 1, 2, 2, 2, 3, 3, 3, 4, 4, 4, 0,
  1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 3, 3, 4, 4, 5, 0,
  1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 3, 3, 4, 5, 5, 0,
  1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 3, 4, 5, 5, 0,
};

// The model of hearing
#define UNDER_NOISE 7.0f    // Decibels by which a noise may be louder than an error that it hides
#define UNDER_TONE 17.0f    // The same for a tone
#define UNDER_ANY 10.0f     // The same in short blocks, which cannot tell
#define SLOPE_UP 14.0f      // Decibels per Bark by which a sound hides less of what is higher,
#define SLOPE_DOWN 27.0f    // and of what is lower
#define DECAY 4.0f          // Decibels per 128 samples at 48 kHz by which it hides less of what comes later,
#define RISE 12.0f          // and of what came before
#define UNREST_POWER 0.6f   // How much it matters that the sound changes within a window
#define QUIET_MARGIN 10.0f  // Decibels below the threshold of hearing at which nothing is heard,
#define QUIET_LIMIT 20.0f   // and the largest threshold, as someone may turn up the volume
#define MID_SHARE 1.5f      // How much the sum
#define SIDE_SHARE 0.3f     // and the difference of two channels matter, compared to the channels

// Decisions
#define SHORT_BIAS 0.85f    // Short blocks have to need this much less.
#define FILTER_GAIN 40.0f   // Bits that a filter has to save
#define NOISE_FROM 6000     // Lowest frequency at which noise may take the place of a band
#define NOISE_PRICE 0.3f    // How bad that is, compared to an error of the same loudness
#define KBD_ALPHA 4         // The shape of that window, as the format has it
#define KBD_TONALITY 0.15f  // The least mean tonality at which the KBD window is tried

// Quantization
#define ROUNDING 0.40f      // Values are rounded up from 0.6 on, as small ones are more frequent.
#define HOLE_PRICE 1.3f     // How bad it is to leave out a band, compared to an error of the same loudness
#define DOUBT_LOW 0.35f     // Between these fractions both neighbors are tried.
#define DOUBT_HIGH 0.70f
#define DOUBT_PRICE 1.2f    // What a bit is worth there, compared to lambda
#define TRIALS 8            // Scalefactors that are tried in each band,
#define TRIALS_BELOW 3      // and how many of them are below the expected one

// Rate control. Levels are the binary logarithm of lambda.
#define RESERVOIR 4.0f      // Size in frames, if the format allows as much
#define DRAIN 0.6f          // The part of it that one frame may take
#define PULL 4.0f           // Difference in level between a full and an empty reservoir
#define PUSH 0.15f          // How fast the level learns
#define LOWEST -13.0f       // More accuracy than this is of no use.
#define HIGHEST 30.0f

// Which set of band widths each of the 13 sample rates uses, and the bands that TNS may reach.
static const uint32_t sample_rates[13] = {96000, 88200, 64000, 48000, 44100, 32000, 24000,
                                          22050, 16000, 12000, 11025, 8000,  7350};
static const uint8_t long_set[13] = {0, 0, 1, 2, 2, 3, 4, 4, 5, 5, 5, 6, 6};
static const uint8_t filter_bands[13] = {31, 31, 34, 40, 42, 51, 46, 46, 42, 42, 42, 39, 39};
static const uint8_t short_set[13] = {0, 0, 0, 1, 1, 1, 2, 2, 3, 3, 3, 4, 4};

// Every user downloads this, and unrolled loops would make it half as large again but little faster.
#pragma clang attribute push(__attribute__((minsize)), apply_to = function)

// Four numbers at a time, with SIMD or without
typedef float vfloat __attribute__((vector_size(16), aligned(4), may_alias));
typedef int32_t vint __attribute__((vector_size(16), aligned(4), may_alias));

#define AT(pointer) (*(const vfloat *)(pointer))
#define PUT(pointer) (*(vfloat *)(pointer))

static inline float lesser(float a, float b) { return a < b ? a : b; }
static inline float greater(float a, float b) { return a > b ? a : b; }
static inline float sum4(vfloat v) { return v[0] + v[1] + v[2] + v[3]; }

static inline vfloat pick4(vint mask, vfloat a, vfloat b) { return (vfloat)((mask & (vint)a) | (~mask & (vint)b)); }
static inline vfloat smaller4(vfloat a, vfloat b) { return pick4((vint)(a < b), a, b); }
static inline vfloat larger4(vfloat a, vfloat b) { return pick4((vint)(a > b), a, b); }

// Off by less than 0.0002
static inline __attribute__((always_inline)) vfloat log2_4(vfloat x)
{
  const vint bits = (vint)x;
  const vfloat m = (vfloat)((bits & 0x7fffff) | 0x3f800000) - 1.0f;
  const vfloat exponent = __builtin_convertvector((bits >> 23) - 127, vfloat);
  return exponent + m * (1.4387257f + m * (-0.6777840f + m * (0.3211889f + m * -0.0821307f)));
}

static inline float log2_1(float x) { return log2_4((vfloat){x, x, x, x})[0]; }

static float two_to_whole(int32_t exponent)
{
  union
  {
    uint32_t bits;
    float value;
  } power = {.bits = (uint32_t)(exponent + 127) << 23};
  return power.value;
}

static float exp2_1(float x)
{
  x = x < -126 ? -126 : x > 127 ? 127 : x;
  const float whole = floorf(x), f = x - whole;
  const float power = 1 + f * (0.6930175f + f * (0.2414487f + f * (0.0519480f + f * 0.0135817f)));
  return two_to_whole((int32_t)whole) * power;
}

// Exactly rounded, as the decoder has the same steps.
static float two_to_sixteenths(int32_t exponent)
{
  double value = two_to_whole(exponent >> 4);
  for (uint32_t i = exponent & 15; i; --i)
    value *= 1.04427378242741384032;
  return (float)value;
}

static float decibels(float db) { return exp2_1(db * 0.33219281f); }

// How far up the cochlea a frequency in Hertz is heard (Traunmueller)
static float bark(float f)
{
  const float z = 26.81f * f / (1960 + f) - 0.53f;
  return z > 20.1f ? z + 0.22f * (z - 20.1f) : z < 2 ? z + 0.15f * (2 - z) : z;
}

// The coefficients that share a scalefactor: a band, of all windows in the group if the blocks are short
typedef struct
{
  uint32_t start, size, group, band;
  float weight;
  float energy;            // Sum of squares
  float peak;              // Largest of power34
  float center;            // The scalefactor that is about best for a lambda of 1
  int32_t lowest, highest; // Those that are of use
  int32_t base;            // The one of the first trial that is kept, or -1
  int32_t scale;           // The chosen one, or -1 if there is none
  int32_t noise;           // The loudness if noise takes the place of the coefficients
  uint8_t book, is_noise;
} unit_t;

typedef struct
{
  float samples[3 * LONG];
  float ahead[2][LONG];         // Spectra of this frame and the next with the usual window
  float slots[SLOTS][SHORT];    // Short spectra. Those of this frame are 4 to 11.
  float x[LONG], power34[LONG]; // What is coded, and the same to the power of 3 / 4
  int16_t q[LONG];              // The same, quantized
  unit_t units[MAX_UNITS];
  float distortion[MAX_UNITS][SCALES]; // The trials. -1 if there was none.
  uint16_t bits[MAX_UNITS][SCALES];
} channel_t;

// What is known of a channel, or of half the sum or difference of two
typedef struct
{
  float mask[2][MAX_LONG_BANDS];     // The power of errors that are about to be heard, in this frame and the next
  float tonality[2][MAX_LONG_BANDS]; // From 0 for noise to 1 for tones
  float time[SLOTS][MAX_SHORT_BANDS]; // The mask of each short spectrum
} signal_t;

// A prediction of each coefficient from those below it. It shapes the noise in time like the sound itself.
typedef struct
{
  uint32_t order, start; // 0 if there is none, and the first band
  int32_t index[MAX_ORDER];
} filter_t;

// One or two channels that are coded together
typedef struct
{
  uint32_t kind, tag, channels, first;
  uint32_t sequence, next_short;
  uint32_t shape, last_shape; // Of the second half of the window. 1 is KBD.
  uint32_t groups, group_size[WINDOWS];
  uint32_t unit_count, bands; // In all, and in each group
  uint8_t ms[MAX_UNITS];      // Whether a unit is half the sum and difference
  filter_t filter;
  signal_t signals[4];        // Left, right, half the sum, half the difference
} element_t;

// The scalefactor bands of long or short blocks
typedef struct
{
  uint32_t count, used;             // All that the sample rate has, and those within the bandwidth
  uint16_t start[MAX_LONG_BANDS];
  float importance[MAX_LONG_BANDS]; // Their width in Bark, more or less
  float quiet[MAX_LONG_BANDS];      // What nobody hears even in silence
  float spread[MAX_LONG_BANDS][MAX_LONG_BANDS]; // [b][from] is how much of band `from` hides errors in band b.
} bands_t;

struct hme_aac
{
  uint32_t rate_index, channels, elements;
  hme_mdct *long_mdct, *short_mdct;
  bands_t longs, shorts;
  uint32_t noise_from, filter_end;  // The first band that may be noise, and the end of those with a filter
  uint8_t short_of[MAX_LONG_BANDS]; // The short band at the same frequencies
  float slot_weight[SEQUENCES][16]; // How much of the window's power is at each short spectrum
  float decay, rise, under_any;     // As factors
  float long_window[2][LONG], short_window[SHORT]; // A sine, and the window of Kaiser, Bessel and Derived
  float slot_cosine[MAX_ORDER + 1][16];
  float reflection[16];             // What a filter can have, by its index plus 8

  uint32_t codes[BOOKS][289]; // code << 8 | length
  // The bits of four values in books 1 to 4, and of two values in books 5 to 8 and 9 to 11, 16 bits for each book
  uint64_t quad_bits[625], pair_bits[225], large_bits[289];
  float power43[8192];              // What a quantized value stands for, before the step
  float step[256], inverse34[256];  // By scalefactor: the step, and one over its power of 3 / 4

  // In bits: what a frame has on average, the size of the reservoir, and what is in it
  float bits_per_frame, capacity, fill;
  float slow, ratio; // The usual level, and how the real bits compare to the estimated ones
  uint32_t started;  // Whether there was a sound yet

  float path[MAX_UNITS + 1][256];
  float residual[2][LONG];
  float work[2 * LONG], reversed[2 * LONG], im[2][LONG], im_slots[2][WINDOWS][SHORT];
  element_t element[5];
  channel_t channel[];
};

// ---------------------------------------------------------------------------------------
// Bits
// ---------------------------------------------------------------------------------------
typedef struct
{
  uint8_t *out;
  uint32_t room, size; // In bytes. What does not fit is only counted.
  uint32_t count;      // Bits that are not written yet, the lowest of `held`
  uint64_t held;
} writer_t;

static void put(writer_t *w, uint32_t value, uint32_t bits)
{
  w->held = w->held << bits | value;
  w->count += bits;
  while (w->count >= 8)
  {
    w->count -= 8;
    if (w->size < w->room)
      w->out[w->size] = (uint8_t)(w->held >> w->count);
    ++w->size;
  }
}

// ---------------------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------------------
static void create_books(hme_aac *aac)
{
  static const uint16_t sizes[BOOKS] = {81, 81, 81, 81, 81, 81, 64, 64, 169, 169, 289, 121};
  const uint8_t *order = code_order;
  for (uint32_t book = 0; book < BOOKS; ++book)
  {
    uint32_t code = 0, symbol = 0;
    for (uint32_t length = 1; length <= MAX_CODE_LENGTH; ++length)
    {
      for (uint32_t i = 0; i < code_counts[book][length - 1]; ++i, ++symbol, ++code)
        aac->codes[book][book == 10 ? code_order_11[symbol] : order[symbol]] = code << 8 | length;
      code <<= 1;
    }
    if (book != 10)
      order += sizes[book];
  }
#define LENGTH(book, symbol) (aac->codes[(book) - 1][symbol] & 255)
#define FOUR(a, b, c, d) ((uint64_t)(a) | (uint64_t)(b) << 16 | (uint64_t)(c) << 32 | (uint64_t)(d) << 48)
  for (int32_t i = 0; i < 625; ++i)
  {
    const int32_t a = i / 125 - 2, b = i / 25 % 5 - 2, c = i / 5 % 5 - 2, d = i % 5 - 2;
    const uint32_t symbol = 27 * abs(a) + 9 * abs(b) + 3 * abs(c) + abs(d), signs = !!a + !!b + !!c + !!d;
    const uint32_t has_code = abs(a) < 2 && abs(b) < 2 && abs(c) < 2 && abs(d) < 2;
    const uint32_t with_signs = has_code ? 27 * a + 9 * b + 3 * c + d + 40 : 0;
    aac->quad_bits[i] = FOUR(has_code ? LENGTH(1, with_signs) : NEVER, has_code ? LENGTH(2, with_signs) : NEVER,
                             LENGTH(3, symbol) + signs, LENGTH(4, symbol) + signs);
  }
  for (int32_t i = 0; i < 225; ++i)
  {
    const int32_t a = i / 15 - 7, b = i % 15 - 7;
    const uint32_t symbol = 8 * abs(a) + abs(b), signs = !!a + !!b, has_code = abs(a) < 5 && abs(b) < 5;
    const uint32_t with_signs = has_code ? 9 * a + b + 40 : 0;
    aac->pair_bits[i] = FOUR(has_code ? LENGTH(5, with_signs) : NEVER, has_code ? LENGTH(6, with_signs) : NEVER,
                             LENGTH(7, symbol) + signs, LENGTH(8, symbol) + signs);
  }
  for (uint32_t i = 0; i < 289; ++i)
  {
    const uint32_t a = i / 17, b = i % 17, signs = !!a + !!b, has_code = a < 13 && b < 13;
    const uint32_t symbol = has_code ? 13 * a + b : 0;
    aac->large_bits[i] = FOUR(has_code ? LENGTH(9, symbol) + signs : NEVER,
                              has_code ? LENGTH(10, symbol) + signs : NEVER,
                              LENGTH(11, i) + signs, 0);
  }
}

// The window that keeps distant frequencies apart better than a sine, at the expense of near ones.
static void create_kbd(float *window)
{
  double sums[LONG + 1], sum = 0;
  for (uint32_t i = 0; i <= LONG; ++i)
  {
    const double t = 2.0 * i / LONG - 1, quarter = KBD_ALPHA * KBD_ALPHA * M_PI * M_PI * (1 - t * t) / 4;
    double term = 1, bessel = 1;
    for (uint32_t k = 1; k < 40; ++k)
    {
      term *= quarter / (k * k);
      bessel += term;
    }
    sum += bessel;
    sums[i] = sum;
  }
  for (uint32_t i = 0; i < LONG; ++i)
    window[i] = (float)sqrt(sums[i] / sum);
}

// Sets up the bands of a kind of block, whose coefficients are `hertz` apart. `loudest` is the power of a sine.
static void create_bands(bands_t *bands, const uint8_t *widths, uint32_t set, float hertz, float loudest, float limit)
{
  while (set)
    set -= !*widths++;
  float center[MAX_LONG_BANDS], width[MAX_LONG_BANDS];
  for (; *widths; ++bands->count)
  {
    const uint32_t b = bands->count, start = bands->start[b], size = 4 * *widths++;
    bands->start[b + 1] = (uint16_t)(start + size);
    if (start * hertz < limit)
      bands->used = b + 1;
    const float low = bark(start * hertz), high = bark((start + size) * hertz);
    center[b] = 0.5f * (low + high);
    width[b] = high - low;
    bands->importance[b] = 31 * width[b]; // This makes level 0 a usual one.
    float least = QUIET_LIMIT;
    for (uint32_t i = 0; i <= 4; ++i)
    {
      // Terhardt's threshold of hearing in decibels, if the largest sample is as loud as 96
      const float k = greater((start + size * i * 0.25f) * hertz, 50) * 0.001f, away = k - 3.3f;
      least = lesser(least, 3.64f * exp2_1(-0.8f * log2_1(k)) - 6.5f * exp2_1(-0.8656f * away * away) +
                              0.001f * k * k * k * k);
    }
    bands->quiet[b] = loudest * decibels(least - QUIET_MARGIN - 96) * lesser(width[b], 1);
  }
  for (uint32_t b = 0; b < bands->count; ++b)
  {
    float sum = 0;
    for (uint32_t from = 0; from < bands->count; ++from)
    {
      const float distance = center[b] - center[from];
      bands->spread[b][from] = decibels(distance > 0 ? -SLOPE_UP * distance : SLOPE_DOWN * distance);
      sum += bands->spread[b][from] * width[from];
    }
    for (uint32_t from = 0; from < bands->count; ++from)
      bands->spread[b][from] *= width[b] / sum;
  }
}

// The bandwidth in Hertz
static float cutoff(float bitrate)
{
  // Kilohertz that are worth their bits, by kbps per channel
  static const float points[][2] = {{0, 5},       {8, 5},   {12, 7.5f}, {16, 10},  {24, 14}, {32, 17},
                                    {48, 18.5f}, {64, 20}, {128, 22},  {160, 24}, {1000, 100}};
  uint32_t i = 1;
  while (points[i][0] * 1000 < bitrate)
    ++i;
  const float *a = points[i - 1], *b = points[i];
  return 1000 * a[1] + (b[1] - a[1]) * (bitrate - 1000 * a[0]) / (b[0] - a[0]);
}

hme_aac *hme_aac_create(uint32_t sample_rate, uint32_t channels, uint32_t bitrate)
{
  uint32_t rate_index = 0;
  while (rate_index < 13 && sample_rates[rate_index] != sample_rate)
    ++rate_index;
  if (rate_index == 13 || !channels || channels == 7 || channels > HME_AUDIO_MAX_CHANNELS)
    return NULL;
  hme_aac *aac = calloc(1, sizeof *aac + channels * sizeof(channel_t));
  if (!aac)
    return NULL;
  aac->rate_index = rate_index;
  aac->channels = channels;
  aac->long_mdct = hme_mdct_create(LONG);
  aac->short_mdct = hme_mdct_create(SHORT);
  if (!aac->long_mdct || !aac->short_mdct)
  {
    hme_aac_destroy(aac);
    return NULL;
  }
  static const char layouts[8][6] = {"1", "2", "12", "121", "122", "122L", "", "1222L"};
  for (uint32_t first = 0, tags[4] = {0}; first < channels; ++aac->elements)
  {
    const char kind = layouts[channels - 1][aac->elements];
    element_t *e = &aac->element[aac->elements];
    e->kind = kind == '1' ? SINGLE : kind == '2' ? PAIR : LOW_FREQUENCIES;
    e->tag = tags[e->kind]++;
    e->channels = kind == '2' ? 2 : 1;
    e->first = first;
    first += e->channels;
  }
  const float least = 8000.0f * channels, most = 6144.0f * channels * sample_rate / LONG;
  const float rate = lesser(greater((float)bitrate, least), most);
  aac->bits_per_frame = rate * LONG / sample_rate;
  const float room = 6144.0f * channels - aac->bits_per_frame;
  aac->capacity = lesser(room, RESERVOIR * aac->bits_per_frame);
  aac->fill = 0.5f * aac->capacity;
  aac->ratio = 1;

  create_books(aac);
  double root = 1; // The cube root of i, by Newton's method from the one before
  for (uint32_t i = 1; i < 8192; ++i)
  {
    for (uint32_t k = 0; k < 4; ++k)
      root -= (root * root * root - i) / (3 * root * root);
    aac->power43[i] = (float)(i * root);
  }
  for (int32_t i = 0; i < 256; ++i)
  {
    aac->step[i] = two_to_sixteenths(4 * (i - SCALE_ONE));
    aac->inverse34[i] = two_to_sixteenths(-3 * (i - SCALE_ONE));
  }
  for (uint32_t i = 0; i < LONG; ++i)
    aac->long_window[0][i] = (float)hme_sine((i + 0.5) / (4 * LONG));
  create_kbd(aac->long_window[1]);
  for (uint32_t i = 0; i < SHORT; ++i)
    aac->short_window[i] = (float)hme_sine((i + 0.5) / (4 * SHORT));

  const float hertz = 0.5f * sample_rate / LONG, limit = cutoff(rate / channels);
  bands_t *longs = &aac->longs, *shorts = &aac->shorts;
  create_bands(longs, long_widths, long_set[rate_index], hertz, 0.25f * LONG * LONG, limit);
  create_bands(shorts, short_widths, short_set[rate_index], 8 * hertz, 0.25f * SHORT * SHORT, limit);
  while (aac->noise_from < longs->count && longs->start[aac->noise_from] * hertz < NOISE_FROM)
    ++aac->noise_from;
  aac->filter_end = longs->used < filter_bands[rate_index] ? longs->used : filter_bands[rate_index];
  for (uint32_t b = 0; b < longs->count; ++b)
    while (shorts->start[aac->short_of[b] + 1] * 16 < longs->start[b] + longs->start[b + 1])
      ++aac->short_of[b];

  for (int32_t i = -8; i < 8; ++i)
    aac->reflection[i + 8] = (float)hme_sine(i / (i < 0 ? 34.0 : 30.0));
  for (uint32_t i = 0; i <= MAX_ORDER; ++i)
    for (uint32_t slot = 0; slot < 16; ++slot)
      aac->slot_cosine[i][slot] = (float)hme_sine(i * (slot + 4.5) / 16 + 0.25);
  // There was silence before the first sample.
  for (uint32_t i = 0; i < 4 * aac->elements; ++i)
    for (uint32_t slot = 0; slot < SLOTS; ++slot)
      memcpy(aac->element[i / 4].signals[i % 4].time[slot], shorts->quiet, MAX_SHORT_BANDS * sizeof(float));
  aac->decay = decibels(-DECAY * 48000 / sample_rate);
  aac->rise = decibels(-RISE * 48000 / sample_rate);
  aac->under_any = decibels(-UNDER_ANY);
  for (uint32_t s = 0; s < SEQUENCES; ++s)
  {
    float sum = 0;
    for (uint32_t slot = 0; slot < 16; ++slot)
    {
      const float t = (slot + 0.5f) / 16;
      const uint32_t flat = s == LONG_STOP ? slot < 8 : s == LONG_START ? slot >= 8 : 0;
      const uint32_t zero = s == LONG_STOP ? slot < 4 : s == LONG_START ? slot >= 12 : 0;
      const float w = zero ? 0 : flat ? 1 : 4 * t * (1 - t); // Close to the square of a sine.
      aac->slot_weight[s][slot] = w;
      sum += w;
    }
    for (uint32_t slot = 0; slot < 16; ++slot)
      aac->slot_weight[s][slot] /= sum;
  }
  return aac;
}

void hme_aac_destroy(hme_aac *aac)
{
  if (!aac)
    return;
  hme_mdct_destroy(aac->long_mdct);
  hme_mdct_destroy(aac->short_mdct);
  free(aac);
}

uint32_t hme_aac_delay(const hme_aac *aac) { return 2 * LONG; }

uint32_t hme_aac_config(const hme_aac *aac, uint8_t *out)
{
  writer_t w = {.out = out, .room = 8};
  put(&w, 2, 5); // AAC-LC
  put(&w, aac->rate_index, 4);
  put(&w, aac->channels == 8 ? 7 : aac->channels, 4);
  put(&w, 0, 3);
  return w.size;
}

uint32_t hme_aac_max_packet(const hme_aac *aac) { return 768 * aac->channels; }

// ---------------------------------------------------------------------------------------
// Analysis
// ---------------------------------------------------------------------------------------

// Transforms what is in aac->work. The imaginary part of the spectrum is the same transform of the reversed samples,
// but for signs that nobody needs.
static void transform(hme_aac *aac, hme_mdct *mdct, uint32_t size, float *out, float *imaginary)
{
  hme_mdct_forward(mdct, aac->work, out);
  if (!imaginary)
    return;
  for (uint32_t i = 0; i < 2 * size; ++i)
    aac->reversed[i] = aac->work[2 * size - 1 - i];
  hme_mdct_forward(mdct, aac->reversed, imaginary);
}

static void transform_long(hme_aac *aac, uint32_t sequence, uint32_t left, uint32_t right, const float *in, float *out,
                           float *imaginary)
{
  enum
  {
    FLAT = (LONG - SHORT) / 2, // Samples beside the short half of a window, which are 0 or as they are
  };
  float *work = aac->work;
  const float *rise = aac->long_window[left], *fall = aac->long_window[right], *edge = aac->short_window;
  memcpy(work, in, 2 * LONG * sizeof *work);
  if (sequence == LONG_STOP)
  {
    memset(work, 0, FLAT * sizeof *work);
    for (uint32_t i = 0; i < SHORT; ++i)
      work[FLAT + i] *= edge[i];
  }
  else
  {
    for (uint32_t i = 0; i < LONG; ++i)
      work[i] *= rise[i];
  }
  if (sequence == LONG_START)
  {
    for (uint32_t i = 0; i < SHORT; ++i)
      work[LONG + FLAT + i] *= edge[SHORT - 1 - i];
    memset(work + 2 * LONG - FLAT, 0, FLAT * sizeof *work);
  }
  else
  {
    for (uint32_t i = 0; i < LONG; ++i)
      work[LONG + i] *= fall[LONG - 1 - i];
  }
  transform(aac, aac->long_mdct, LONG, out, imaginary);
}

static void transform_short(hme_aac *aac, const float *in, float *out, float *imaginary)
{
  for (uint32_t i = 0; i < SHORT; ++i)
  {
    aac->work[i] = in[i] * aac->short_window[i];
    aac->work[SHORT + i] = in[SHORT + i] * aac->short_window[SHORT - 1 - i];
  }
  transform(aac, aac->short_mdct, SHORT, out, imaginary);
}

// Half the power of the complex spectrum of a signal: a channel, or half the sum or difference of two.
static void power_of(const float *re, const float *im, const float *re2, const float *im2, float sign, uint32_t count,
                     float *power)
{
  for (uint32_t i = 0; i < count; i += 4)
  {
    vfloat r = AT(re + i), j = AT(im + i);
    if (re2)
    {
      r = 0.5f * (r + sign * AT(re2 + i));
      j = 0.5f * (j + sign * AT(im2 + i));
    }
    PUT(power + i) = 0.5f * (r * r + j * j);
  }
}

static void find_long_mask(const hme_aac *aac, const float *power, float *mask, float *tonality)
{
  float energy[MAX_LONG_BANDS], logs[MAX_LONG_BANDS], maskers[MAX_LONG_BANDS] = {0};
  for (uint32_t b = 0; b < aac->longs.count; ++b)
  {
    vfloat sum = {0}, log_sum = {0};
    for (uint32_t i = aac->longs.start[b]; i < aac->longs.start[b + 1]; i += 4)
    {
      sum += AT(power + i);
      log_sum += log2_4(AT(power + i) + 1e-9f);
    }
    energy[b] = sum4(sum);
    logs[b] = sum4(log_sum);
  }
  for (uint32_t b = 0; b < aac->longs.count; ++b)
  {
    // The geometric mean of a noise is well below the arithmetic one, and that of a tone is far below. Narrow bands
    // are too few values to tell, so their neighbors help.
    uint32_t low = b, high = b + 1;
    float sum = energy[b], log_sum = logs[b];
    while (aac->longs.start[high] - aac->longs.start[low] < 20)
    {
      if (low > 0)
      {
        --low;
        sum += energy[low];
        log_sum += logs[low];
      }
      if (high < aac->longs.count)
      {
        sum += energy[high];
        log_sum += logs[high];
        ++high;
      }
    }
    const float count = aac->longs.start[high] - aac->longs.start[low];
    const float below = 3.0103f * (log2_1(sum / count + 1e-9f) - log_sum / count); // About 2.5 dB for noise
    tonality[b] = lesser(greater((below - 4) / 12, 0), 1);
    maskers[b] = energy[b] * decibels(-(UNDER_NOISE + (UNDER_TONE - UNDER_NOISE) * tonality[b]));
  }
  for (uint32_t b = 0; b < aac->longs.count; ++b)
  {
    vfloat sum = {0};
    for (uint32_t i = 0; i < aac->longs.count; i += 4)
      sum += AT(&aac->longs.spread[b][i]) * AT(maskers + i);
    mask[b] = sum4(sum);
  }
}

static void find_short_mask(const hme_aac *aac, const float *power, float *mask)
{
  float maskers[MAX_SHORT_BANDS] = {0};
  for (uint32_t b = 0; b < aac->shorts.count; ++b)
  {
    vfloat sum = {0};
    for (uint32_t i = aac->shorts.start[b]; i < aac->shorts.start[b + 1]; i += 4)
      sum += AT(power + i);
    maskers[b] = sum4(sum) * aac->under_any;
  }
  for (uint32_t b = 0; b < aac->shorts.count; ++b)
  {
    vfloat sum = {0};
    for (uint32_t i = 0; i < MAX_SHORT_BANDS; i += 4)
      sum += AT(&aac->shorts.spread[b][i]) * AT(maskers + i);
    mask[b] = sum4(sum) + aac->shorts.quiet[b];
  }
}

// How much less noise is allowed in each short band as the sound is not even over the window of a long frame: the mean
// of the mask over the window times the mean of its inverse. The noise is even, or has the given envelope.
static void find_unrest(const hme_aac *aac, const signal_t *signal, uint32_t next, uint32_t sequence,
                        const float *envelope, float *unrest)
{
  float noise = 0;
  vfloat mean[MAX_SHORT_BANDS / 4] = {0}, inverse[MAX_SHORT_BANDS / 4] = {0};
  for (uint32_t slot = 0; slot < 16 - next; ++slot) // The last one of the next frame is not known yet.
  {
    const float w = aac->slot_weight[sequence][slot], n = envelope ? w * envelope[slot] : w;
    noise += n;
    for (uint32_t i = 0; i < MAX_SHORT_BANDS / 4; ++i)
    {
      const vfloat m = AT(&signal->time[slot + WINDOWS * next][4 * i]) + 1e-20f;
      mean[i] += w * m;
      inverse[i] += n / m;
    }
  }
  for (uint32_t i = 0; i < MAX_SHORT_BANDS / 4; ++i)
  {
    const vfloat power = log2_4(mean[i] * inverse[i] / noise);
    for (uint32_t k = 0; k < 4; ++k)
      unrest[4 * i + k] = noise * exp2_1(UNREST_POWER * power[k]);
  }
}

static float weigh_long(const hme_aac *aac, const signal_t *signal, uint32_t next, const float *unrest, uint32_t b)
{
  return aac->longs.importance[b] * unrest[aac->short_of[b]] / (signal->mask[next][b] + aac->longs.quiet[b]);
}

// The transform of a short block sums up over an eighth of the samples.
static float weigh_short(const hme_aac *aac, const signal_t *signal, uint32_t slot, uint32_t b)
{
  return 0.125f * aac->shorts.importance[b] / signal->time[slot][b];
}

// The factor from a weight to one over the error that is about right at the usual level.
static float usual_scale(const hme_aac *aac) { return 1.386f * exp2_1(-aac->slow); }

// The bits that coefficients need when an error of 1 / scale is allowed in each: nothing if they are below it, but then
// they are lost, which counts like bits. With a second channel, half the sum or difference is meant.
static float bits_needed(const float *x, const float *y, float sign, uint32_t count, float scale)
{
  const vfloat one = {1, 1, 1, 1};
  vfloat lost = {0}, bits = {0};
  for (uint32_t i = 0; i < count; i += 4)
  {
    const vfloat v = y ? 0.5f * (AT(x + i) + sign * AT(y + i)) : AT(x + i);
    const vfloat ratio = scale * v * v;
    lost += smaller4(ratio, one);
    bits += log2_4(larger4(ratio, one));
  }
  return 0.7213f * sum4(lost) + 0.5f * sum4(bits);
}

typedef struct
{
  float direct[2], mixed[2];
} pair_weights;

// Errors are heard in each channel as well as in the sum and difference of both. When a pair is coded as half the sum
// and difference, an error in either is in both channels.
static pair_weights pair_up(const float *weight)
{
  const float mid = MID_SHARE * weight[2], side = SIDE_SHARE * weight[3], both = 0.25f * (mid + side);
  return (pair_weights){
    .direct = {0.5f * (weight[0] + both), 0.5f * (weight[1] + both)},
    .mixed = {0.5f * (weight[0] + weight[1] + mid), 0.5f * (weight[0] + weight[1] + side)},
  };
}

// The bits that a band needs in one or two channels, and whether it takes fewer as half the sum and difference.
static float band_bits(const float *left, const float *right, uint32_t size, const float *weight, float scale,
                       uint8_t *mixed)
{
  *mixed = 0;
  if (!right)
    return bits_needed(left, NULL, 0, size, scale * weight[0]);
  const pair_weights w = pair_up(weight);
  const float direct = bits_needed(left, NULL, 0, size, scale * w.direct[0]) +
                       bits_needed(right, NULL, 0, size, scale * w.direct[1]);
  const float mix = bits_needed(left, right, 1, size, scale * w.mixed[0]) +
                    bits_needed(left, right, -1, size, scale * w.mixed[1]);
  *mixed = mix < direct;
  return lesser(mix, direct);
}

// Weighs the bands of a long frame, this one or the next. Returns the bits that they need, in all and each, and those
// that a sound without changes would save at most.
static float weigh_frame(const hme_aac *aac, const element_t *e, uint32_t next, uint32_t sequence, const float *left,
                         const float *right, float weight[MAX_LONG_BANDS][4], float *needed, float *hope)
{
  const float scale = usual_scale(aac);
  const uint32_t signals = right ? 4 : 1;
  float unrest[4][MAX_SHORT_BANDS], total = 0;
  *hope = 0;
  for (uint32_t s = 0; s < signals; ++s)
    find_unrest(aac, &e->signals[s], next, sequence, NULL, unrest[s]);
  for (uint32_t b = 0; b < aac->longs.used; ++b)
  {
    const uint32_t start = aac->longs.start[b], size = aac->longs.start[b + 1] - start;
    float worst = 1;
    for (uint32_t s = 0; s < signals; ++s)
    {
      weight[b][s] = weigh_long(aac, &e->signals[s], next, unrest[s], b);
      worst = greater(worst, unrest[s][aac->short_of[b]]);
    }
    uint8_t mixed;
    needed[b] = band_bits(left + start, right ? right + start : NULL, size, weight[b], scale, &mixed);
    total += needed[b];
    *hope += lesser(needed[b], 0.5f * size * log2_1(worst));
  }
  return total;
}

static void apply_filter(const float *a, uint32_t order, const float *in, uint32_t count, float *out)
{
  for (uint32_t k = 0; k < count; ++k)
  {
    float sum = in[k];
    for (uint32_t i = 1; i <= order && i <= k; ++i)
      sum += a[i] * in[k - i];
    out[k] = sum;
  }
}

// Finds the filter that predicts best (Levinson and Durbin), with the coefficients that the format has. Returns the
// part of the power that is left.
static float predict(const hme_aac *aac, const float *correlation, float *a, filter_t *filter)
{
  float error = 1.0001f;
  filter->order = 0;
  for (uint32_t m = 1; m <= MAX_ORDER; ++m)
  {
    float sum = 0, before[MAX_ORDER + 1];
    for (uint32_t i = 0; i < m; ++i)
    {
      before[i] = a[i];
      sum += a[i] * correlation[m - i] / correlation[0];
    }
    int32_t index = 0;
    for (int32_t i = -8; i < 8; ++i)
      if (fabsf(aac->reflection[i + 8] + sum / error) < fabsf(aac->reflection[index + 8] + sum / error))
        index = i;
    const float k = aac->reflection[index + 8];
    filter->index[m - 1] = index;
    if (index)
      filter->order = m;
    for (uint32_t i = 1; i < m; ++i)
      a[i] = before[i] + k * before[m - i];
    a[m] = k;
    error *= 1 - k * k;
  }
  return error;
}

// Looks for a filter that saves bits. If there is one, the filtered spectra are in aac->residual, and the weights are
// changed. Returns the bits saved.
static float find_filter(hme_aac *aac, const element_t *e, uint32_t next, uint32_t sequence, const float *left,
                         const float *right, float weight[MAX_LONG_BANDS][4], const float *needed, filter_t *filter)
{
  const float *const x[2] = {left, right}, scale = usual_scale(aac);
  const uint32_t end = aac->filter_end, signals = right ? 4 : 1;
  uint32_t first = 0;
  while (first < end && aac->longs.start[first] < 32)
    ++first;
  filter->order = 0;
  if (first + 4 > end || e->kind == LOW_FREQUENCIES)
    return 0;

  // The correlation of neighbors, with all bands made equally loud.
  const uint32_t from = aac->longs.start[first], count = aac->longs.start[end] - from;
  float correlation[MAX_ORDER + 1] = {0}, *flat = aac->work;
  for (uint32_t i = 0; i < e->channels; ++i)
  {
    for (uint32_t b = first; b < end; ++b)
    {
      const uint32_t start = aac->longs.start[b], stop = aac->longs.start[b + 1];
      vfloat sum = {0};
      for (uint32_t k = start; k < stop; k += 4)
        sum += AT(x[i] + k) * AT(x[i] + k);
      const float gain = 1 / sqrtf(sum4(sum) / (stop - start) + 1 / (scale * weight[b][i]));
      for (uint32_t k = start; k < stop; k += 4)
        PUT(flat + k - from) = gain * AT(x[i] + k);
    }
    for (uint32_t lag = 0; lag <= MAX_ORDER; ++lag)
    {
      vfloat sum = {0};
      for (uint32_t k = MAX_ORDER; k < count; k += 4)
        sum += AT(flat + k) * AT(flat + k - lag);
      correlation[lag] += sum4(sum) * (1 - 0.0004f * lag * lag);
    }
  }
  float a[MAX_ORDER + 1] = {1};
  if (correlation[0] <= 0 || predict(aac, correlation, a, filter) > 0.97f)
  {
    filter->order = 0;
    return 0;
  }

  // The decoder's filter gives the noise this envelope.
  const uint32_t order = filter->order;
  float envelope[16], unrest[4][MAX_SHORT_BANDS];
  for (uint32_t slot = 0; slot < 16; ++slot)
  {
    float sum = 0;
    for (uint32_t lag = 0; lag <= order; ++lag)
      for (uint32_t i = lag; i <= order; ++i)
        sum += (lag ? 2 : 1) * a[i] * a[i - lag] * aac->slot_cosine[lag][slot];
    envelope[slot] = 1 / greater(sum, 0.001f);
  }
  for (uint32_t s = 0; s < signals; ++s)
    find_unrest(aac, &e->signals[s], next, sequence, envelope, unrest[s]);
  for (uint32_t i = 0; i < e->channels; ++i)
    apply_filter(a, order, x[i] + from, count, aac->residual[i] + from);

  // It reaches down to where that helps.
  float shaped[MAX_LONG_BANDS][4], gain = 0, best = 0;
  for (uint32_t b = end; b-- > first;)
  {
    const uint32_t start = aac->longs.start[b], size = aac->longs.start[b + 1] - start;
    for (uint32_t s = 0; s < signals; ++s)
      shaped[b][s] = weigh_long(aac, &e->signals[s], next, unrest[s], b);
    uint8_t mixed;
    gain += needed[b] - band_bits(aac->residual[0] + start, right ? aac->residual[1] + start : NULL, size, shaped[b],
                                  scale, &mixed);
    if (gain > best)
    {
      best = gain;
      filter->start = b;
    }
  }
  if (best < FILTER_GAIN + (4 * order + 16) * e->channels)
  {
    filter->order = 0;
    return 0;
  }
  memcpy(weight[filter->start], shaped[filter->start], (end - filter->start) * sizeof *weight);
  const uint32_t start = aac->longs.start[filter->start];
  for (uint32_t i = 0; i < e->channels; ++i)
    apply_filter(a, order, x[i] + start, aac->longs.start[end] - start, aac->residual[i] + start);
  return best;
}

// Whether short blocks suit the next frame better than a long one.
static uint32_t wants_short(hme_aac *aac, const element_t *e)
{
  const channel_t *c = &aac->channel[e->first];
  const uint32_t pair = e->channels == 2;
  const float *left = c[0].ahead[1], *right = pair ? c[1].ahead[1] : NULL;
  float weight[MAX_LONG_BANDS][4], needed[MAX_LONG_BANDS], hope;
  float needs_long = weigh_frame(aac, e, 1, ONLY_LONG, left, right, weight, needed, &hope);
  if (hope < (1 - SHORT_BIAS) * needs_long)
    return 0;
  filter_t filter;
  needs_long -= find_filter(aac, e, 1, ONLY_LONG, left, right, weight, needed, &filter);
  float needs_short = 0;
  for (uint32_t slot = 12; slot < 12 + WINDOWS; ++slot)
    for (uint32_t b = 0; b < aac->shorts.used; ++b)
    {
      const uint32_t start = aac->shorts.start[b], size = aac->shorts.start[b + 1] - start;
      float w[4];
      uint8_t mixed;
      for (uint32_t s = 0; s < (pair ? 4u : 1u); ++s)
        w[s] = weigh_short(aac, &e->signals[s], slot, b);
      needs_short += band_bits(c[0].slots[slot] + start, pair ? c[1].slots[slot] + start : NULL, size, w,
                               usual_scale(aac), &mixed);
    }
  return needs_short < SHORT_BIAS * needs_long;
}

// Looks at the frame after the one that is about to be coded.
static void analyze(hme_aac *aac, element_t *e)
{
  channel_t *c = &aac->channel[e->first];
  float power[LONG];
  for (uint32_t i = 0; i < e->channels; ++i)
  {
    memcpy(c[i].ahead[0], c[i].ahead[1], sizeof c[i].ahead[0]);
    transform_long(aac, ONLY_LONG, 0, 0, c[i].samples + LONG, c[i].ahead[1], aac->im[i]);
    memmove(c[i].slots[0], c[i].slots[WINDOWS], (SLOTS - WINDOWS) * sizeof c[i].slots[0]);
    for (uint32_t t = 0; t < WINDOWS; ++t)
      transform_short(aac, c[i].samples + (15 + t) * SHORT - SHORT / 2, c[i].slots[15 + t], aac->im_slots[i][t]);
  }
  for (uint32_t s = 0; s < (e->channels == 2 ? 4u : 1u); ++s)
  {
    signal_t *signal = &e->signals[s];
    const uint32_t i = s == 1;
    const channel_t *other = s > 1 ? &c[1] : NULL;
    const float sign = s == 3 ? -1 : 1;
    memcpy(signal->mask[0], signal->mask[1], sizeof signal->mask[0]);
    memcpy(signal->tonality[0], signal->tonality[1], sizeof signal->tonality[0]);
    power_of(c[i].ahead[1], aac->im[i], other ? other->ahead[1] : NULL, aac->im[1], sign, LONG, power);
    find_long_mask(aac, power, signal->mask[1], signal->tonality[1]);
    memmove(signal->time[0], signal->time[WINDOWS], (SLOTS - WINDOWS) * sizeof signal->time[0]);
    for (uint32_t t = 0; t < WINDOWS; ++t)
    {
      const uint32_t slot = 15 + t;
      power_of(c[i].slots[slot], aac->im_slots[i][t], other ? other->slots[slot] : NULL, aac->im_slots[1][t], sign,
               SHORT, power);
      find_short_mask(aac, power, signal->time[slot]);
      for (uint32_t b = 0; b < aac->shorts.count; ++b)
        signal->time[slot][b] = greater(signal->time[slot][b], signal->time[slot - 1][b] * aac->decay);
    }
    for (uint32_t slot = 15 + WINDOWS - 1; slot-- > 14;)
      for (uint32_t b = 0; b < aac->shorts.count; ++b)
        signal->time[slot][b] = greater(signal->time[slot][b], signal->time[slot + 1][b] * aac->rise);
  }
  e->next_short = e->kind != LOW_FREQUENCIES && wants_short(aac, e);
}

// ---------------------------------------------------------------------------------------
// Preparation: from samples to coefficients in the order of the bitstream, with their weights
// ---------------------------------------------------------------------------------------

// Short blocks next to each other may share their scalefactors. Finds the groups that need the fewest bits.
static void group_windows(const hme_aac *aac, element_t *e)
{
  const channel_t *c = &aac->channel[e->first];
  float weight[2][WINDOWS][MAX_SHORT_BANDS] = {0}, energy[2][WINDOWS][MAX_SHORT_BANDS] = {0};
  float half[MAX_SHORT_BANDS] = {0}; // Of the coefficients in each band
  for (uint32_t b = 0; b < aac->shorts.used; ++b)
  {
    const uint32_t start = aac->shorts.start[b], end = aac->shorts.start[b + 1];
    half[b] = 0.5f * (end - start);
    for (uint32_t i = 0; i < e->channels; ++i)
      for (uint32_t t = 0; t < WINDOWS; ++t)
      {
        weight[i][t][b] = weigh_short(aac, &e->signals[i], 4 + t, b);
        for (uint32_t k = start; k < end; ++k)
          energy[i][t][b] += c[i].slots[4 + t][k] * c[i].slots[4 + t][k] / (end - start);
      }
  }
  float best[WINDOWS + 1] = {0};
  uint32_t from[WINDOWS + 1];
  for (uint32_t end = 1; end <= WINDOWS; ++end)
  {
    best[end] = 1e30f;
    for (uint32_t start = 0; start < end; ++start)
    {
      float cost = best[start];
      for (uint32_t i = 0; i < e->channels; ++i)
      {
        cost += 20;
        for (uint32_t b = 0; b < MAX_SHORT_BANDS; b += 4)
        {
          vfloat sum = {0}, bits = {0};
          for (uint32_t t = start; t < end; ++t)
            sum += AT(&weight[i][t][b]);
          for (uint32_t t = start; t < end; ++t)
            bits += log2_4(1 + sum * (usual_scale(aac) / (end - start)) * AT(&energy[i][t][b]));
          bits *= AT(half + b);
          cost += sum4(bits + smaller4(bits, (vfloat){4, 4, 4, 4})); // A scalefactor takes about 4.
        }
      }
      if (cost < best[end])
      {
        best[end] = cost;
        from[end] = start;
      }
    }
  }
  e->groups = 0;
  for (uint32_t end = WINDOWS; end; end = from[end])
    ++e->groups;
  for (uint32_t end = WINDOWS, g = e->groups; end; end = from[end])
    e->group_size[--g] = end - from[end];
}

// Makes the spectra of a long frame, with the better window and a filter if there is one, and weighs its bands.
static void prepare_long(hme_aac *aac, element_t *e, float weight[MAX_LONG_BANDS][4])
{
  channel_t *c = &aac->channel[e->first];
  const uint32_t pair = e->channels == 2;
  float *left = c[0].ahead[0], *right = pair ? c[1].ahead[0] : NULL, needed[MAX_LONG_BANDS], hope;
  if (e->sequence != ONLY_LONG || e->last_shape)
    for (uint32_t i = 0; i < e->channels; ++i)
      transform_long(aac, e->sequence, e->last_shape, 0, c[i].samples, c[i].ahead[0], NULL);
  float total = weigh_frame(aac, e, 0, e->sequence, left, right, weight, needed, &hope);

  float tonality = 0;
  for (uint32_t b = 0; b < aac->longs.used; ++b)
    tonality += greater(e->signals[0].tonality[0][b], pair ? e->signals[1].tonality[0][b] : 0) / aac->longs.used;
  if (e->sequence != LONG_START && e->kind != LOW_FREQUENCIES && tonality > KBD_TONALITY)
  {
    for (uint32_t i = 0; i < e->channels; ++i)
      transform_long(aac, e->sequence, e->last_shape, 1, c[i].samples, c[i].x, NULL);
    e->shape = weigh_frame(aac, e, 0, e->sequence, c[0].x, pair ? c[1].x : NULL, weight, needed, &hope) < total;
    if (e->shape)
      for (uint32_t i = 0; i < e->channels; ++i)
        memcpy(c[i].ahead[0], c[i].x, sizeof c[i].x);
    else
      weigh_frame(aac, e, 0, e->sequence, left, right, weight, needed, &hope);
  }

  if (hope >= FILTER_GAIN && find_filter(aac, e, 0, e->sequence, left, right, weight, needed, &e->filter) > 0)
  {
    const uint32_t start = aac->longs.start[e->filter.start], size = aac->longs.start[aac->filter_end] - start;
    for (uint32_t i = 0; i < e->channels; ++i)
      memcpy(c[i].ahead[0] + start, aac->residual[i] + start, size * sizeof(float));
  }
}

// What it costs, in bits, when noise takes the place of a band. That is an error as loud as the band, but one that is
// hardly heard if the band is a noise itself.
static float noise_cost(const float *x, uint32_t size, float weight, float tonality, int32_t *loudness)
{
  vfloat energy = {0};
  for (uint32_t i = 0; i < size; i += 4)
    energy += AT(x + i) * AT(x + i);
  const float sum = sum4(energy);
  *loudness = (int32_t)floorf(2 * log2_1(sum + 1e-20f) + 64.5f);
  return 0.7213f * weight * sum * (NOISE_PRICE + 4 * tonality) + 4;
}

static void create_unit(channel_t *c, unit_t *unit)
{
  vfloat energy = {0}, roots = {0}, peaks = {0};
  for (uint32_t k = unit->start; k < unit->start + unit->size; k += 4)
  {
    const vfloat x = __builtin_elementwise_abs(AT(c->x + k)), root = __builtin_elementwise_sqrt(x);
    const vfloat power = __builtin_elementwise_sqrt(x * root);
    PUT(c->power34 + k) = power;
    energy += x * x;
    roots += root;
    peaks = larger4(peaks, power);
  }
  unit->energy = sum4(energy);
  unit->peak = greater(greater(peaks[0], peaks[1]), greater(peaks[2], peaks[3]));
  if (unit->peak == 0)
    return;
  // With the power law of the format, the mean error of a value x is 4 / 27 * step^1.5 * |x|^0.5. The best step is
  // where a finer one saves as much error as it takes bits, for a lambda of 1.
  unit->center = SCALE_ONE + 0.5f + 2.6667f * log2_1(4.87f * unit->size / (unit->weight * sum4(roots)));
  unit->highest = (int32_t)lesser(floorf(SCALE_ONE + 5.3333f * log2_1(unit->peak / (1 - ROUNDING))), 255);
  // The largest value is 8191.
  unit->lowest = (int32_t)greater(ceilf(SCALE_ONE + 5.3333f * log2_1(unit->peak / 8180)), 0);
}

static void prepare(hme_aac *aac, element_t *e)
{
  channel_t *c = &aac->channel[e->first];
  const uint32_t is_short = e->sequence == EIGHT_SHORT, pair = e->channels == 2;
  const bands_t *bands = is_short ? &aac->shorts : &aac->longs;
  const float scale = usual_scale(aac);
  float long_weight[MAX_LONG_BANDS][4];
  e->filter.order = 0;
  e->groups = e->group_size[0] = 1;
  if (is_short)
    group_windows(aac, e);
  else
    prepare_long(aac, e, long_weight);
  e->bands = bands->used;
  while (e->kind == LOW_FREQUENCIES && bands->start[e->bands] > 12) // The format allows no more.
    --e->bands;
  e->unit_count = 0;
  uint32_t position = 0;
  for (uint32_t g = 0, window = 0; g < e->groups; window += e->group_size[g++])
    for (uint32_t b = 0; b < e->bands; ++b)
    {
      const uint32_t u = e->unit_count++, windows = e->group_size[g];
      const uint32_t start = bands->start[b], width = bands->start[b + 1] - start, size = width * windows;
      float w[4] = {0}, *left = c[0].x + position, *right = pair ? c[1].x + position : NULL;
      for (uint32_t s = 0; s < (pair ? 4u : 1u); ++s)
        if (is_short)
          for (uint32_t t = window; t < window + windows; ++t)
            w[s] += weigh_short(aac, &e->signals[s], 4 + t, b) / windows;
        else
          w[s] = long_weight[b][s];
      for (uint32_t i = 0; i < e->channels; ++i)
        for (uint32_t t = 0; t < windows; ++t)
          memcpy(c[i].x + position + t * width, (is_short ? c[i].slots[4 + window + t] : c[i].ahead[0]) + start,
                 width * sizeof(float));

      const float bits = band_bits(left, right, size, w, scale, &e->ms[u]);
      const pair_weights p = pair_up(w);
      const float *weight = !pair ? w : e->ms[u] ? p.mixed : p.direct;
      uint32_t is_noise = 0;
      int32_t noise[2] = {0};
      if (!is_short && b >= aac->noise_from)
      {
        float cost = 0;
        for (uint32_t i = 0; i < e->channels; ++i)
          cost += noise_cost(c[i].x + position, size, scale * (pair ? p.direct : w)[i], e->signals[i].tonality[0][b],
                             &noise[i]);
        is_noise = cost < bits;
      }
      if (is_noise)
        e->ms[u] = 0;
      if (e->ms[u])
        for (uint32_t i = 0; i < size; ++i)
        {
          const float mid = 0.5f * (left[i] + right[i]);
          right[i] = left[i] - mid;
          left[i] = mid;
        }
      for (uint32_t i = 0; i < e->channels; ++i)
      {
        unit_t *unit = &c[i].units[u];
        *unit = (unit_t){.start = position, .size = size, .group = g, .band = b, .weight = weight[i], .scale = -1,
                         .base = -1, .is_noise = is_noise, .noise = noise[i]};
        create_unit(&c[i], unit);
      }
      position += size;
    }
}

// ---------------------------------------------------------------------------------------
// Scalefactors
// ---------------------------------------------------------------------------------------

// The place of two values in large_bits. Those above 15 are written after the code, as as many ones as the number has
// binary digits beyond 5, a zero, and the number without its first digit.
static inline uint32_t pair_symbol(int32_t a, int32_t b, uint32_t *escapes)
{
  a = abs(a);
  b = abs(b);
  if (a > 15)
  {
    *escapes += 2 * (31 - __builtin_clz(a)) - 3;
    a = 16;
  }
  if (b > 15)
  {
    *escapes += 2 * (31 - __builtin_clz(b)) - 3;
    b = 16;
  }
  return 17 * a + b;
}

// Quantizes a unit as a trial. Returns the bits it takes with the best book.
static uint32_t try_scale(const hme_aac *aac, const channel_t *c, const unit_t *u, int32_t scale, float *distortion)
{
  const float up = aac->inverse34[scale], down = aac->step[scale];
  const int32_t largest = (int32_t)(u->peak * up + ROUNDING);
  uint64_t bits = 0;
  uint32_t escapes = 0;
  vfloat errors = {0};
  for (uint32_t k = u->start; k < u->start + u->size; k += 4)
  {
    const vint sign = (vint)AT(c->x + k) >> 31;
    const vint whole = __builtin_convertvector(AT(c->power34 + k) * up + ROUNDING, vint);
    const vfloat back = {aac->power43[whole[0]], aac->power43[whole[1]], aac->power43[whole[2]],
                         aac->power43[whole[3]]};
    const vfloat error = __builtin_elementwise_abs(AT(c->x + k)) - back * down;
    errors += error * error;
    const vint q = (whole ^ sign) - sign;
    if (largest <= 2)
      bits += aac->quad_bits[125 * q[0] + 25 * q[1] + 5 * q[2] + q[3] + 312];
    else if (largest <= 7)
      bits += aac->pair_bits[15 * q[0] + q[1] + 112] + aac->pair_bits[15 * q[2] + q[3] + 112];
    else
      bits += aac->large_bits[pair_symbol(q[0], q[1], &escapes)] + aac->large_bits[pair_symbol(q[2], q[3], &escapes)];
  }
  *distortion = sum4(errors);
  uint32_t least = 65535;
  for (uint32_t i = 0; i < (largest > 7 ? 3 : 4); ++i, bits >>= 16)
    least = (bits & 65535) < least ? (uint32_t)(bits & 65535) : least;
  return least + escapes;
}

// Leaving out a unit costs its energy, unless a noise takes its place.
static float skip_cost(const unit_t *u) { return u->is_noise ? 0 : HOLE_PRICE * u->weight * u->energy; }

// Chooses the scalefactors of a channel, which are written as differences to the one before: finds the cheapest path
// through the units, whose states are the last scalefactor. Units that are left out do not change it. Returns the
// estimated bits.
static float choose_scales(hme_aac *aac, channel_t *c, uint32_t count, float lambda)
{
  float change_cost[121]; // By the scalefactor before minus the one after, plus 60
  for (int32_t i = 0; i <= 120; ++i)
    change_cost[i] = lambda * (aac->codes[11][120 - i] & 255);
  float(*path)[256] = aac->path;
  float idle[MAX_UNITS + 1] = {0};                 // The cost when nothing is coded so far
  int32_t lows[MAX_UNITS + 1], highs[MAX_UNITS + 1]; // The states that are of use
  lows[0] = 255;
  highs[0] = -1;
  for (uint32_t i = 0; i < count; ++i)
  {
    unit_t *u = &c->units[i];
    const float skip = skip_cost(u), *last = path[i];
    float *next = path[i + 1];
    const int32_t low = lows[i], high = highs[i];
    int32_t from = 255, to = -1; // What to try
    if (u->peak > 0 && !u->is_noise && u->lowest <= u->highest)
    {
      from = (int32_t)(u->center + 2.6667f * log2_1(lambda)) - TRIALS_BELOW;
      from = from > u->highest - TRIALS + 1 ? u->highest - TRIALS + 1 : from;
      from = from < u->lowest ? u->lowest : from;
      to = from + TRIALS - 1 > u->highest ? u->highest : from + TRIALS - 1;
      if (u->base < 0 || from < u->base || to >= u->base + SCALES)
      {
        u->base = from < 8 ? 0 : from - 8;
        for (uint32_t k = 0; k < SCALES; ++k)
          c->distortion[i][k] = -1;
      }
    }
    int32_t next_low = from < low ? from : low, next_high = to > high ? to : high;
    for (int32_t s = next_low; s <= next_high; ++s)
      next[s] = s >= low && s <= high ? last[s] + skip : 1e30f;
    for (int32_t s = from; s <= to; ++s)
    {
      float *distortion = &c->distortion[i][s - u->base];
      uint16_t *bits = &c->bits[i][s - u->base];
      if (*distortion < 0)
        *bits = (uint16_t)try_scale(aac, c, u, s, distortion);
      // The first scalefactor is written elsewhere, and once more as no difference, which takes a bit.
      float best = idle[i] + lambda;
      int32_t before = low > s - 60 ? low : s - 60;
      const int32_t end = high < s + 60 ? high : s + 60;
      vfloat least = {best, best, best, best};
      for (; before + 3 <= end; before += 4)
        least = smaller4(least, AT(last + before) + AT(change_cost + 60 + before - s));
      best = lesser(lesser(least[0], least[1]), lesser(least[2], least[3]));
      for (; before <= end; ++before)
        best = lesser(best, last[before] + change_cost[60 + before - s]);
      next[s] = lesser(next[s], best + u->weight * *distortion + lambda * *bits);
    }
    // No difference takes more than 19 bits, so states that are worse by more are of no use.
    idle[i + 1] = idle[i] + skip;
    float limit = idle[i + 1] + lambda;
    for (int32_t s = next_low; s <= next_high; ++s)
      limit = lesser(limit, next[s]);
    limit += MAX_CODE_LENGTH * lambda;
    while (next_low <= next_high && next[next_low] > limit)
      ++next_low;
    while (next_low <= next_high && next[next_high] > limit)
      --next_high;
    lows[i + 1] = next_low <= next_high ? next_low : 255;
    highs[i + 1] = next_low <= next_high ? next_high : -1;
  }

  // Back along the cheapest path
  float best = idle[count], total = 0;
  int32_t state = -1;
  for (int32_t s = lows[count]; s <= highs[count]; ++s)
    if (path[count][s] < best)
    {
      best = path[count][s];
      state = s;
    }
  for (uint32_t i = count; i-- > 0;)
  {
    unit_t *u = &c->units[i];
    u->scale = -1;
    if (state < 0 ||
        (state >= lows[i] && state <= highs[i] && path[i + 1][state] == path[i][state] + skip_cost(u)))
      continue;
    u->scale = state;
    float least = idle[i] + lambda;
    int32_t before = -1;
    for (int32_t s = lows[i]; s <= highs[i]; ++s)
      if (abs(s - state) <= 60 && path[i][s] + change_cost[60 + s - state] < least)
      {
        least = path[i][s] + change_cost[60 + s - state];
        before = s;
      }
    total += c->bits[i][state - u->base] + (before < 0 ? 1 : aac->codes[11][60 + state - before] & 255);
    state = before;
  }
  return total;
}

// ---------------------------------------------------------------------------------------
// Quantization and codebooks
// ---------------------------------------------------------------------------------------
static const uint8_t book_largest[BOOKS] = {0, 1, 1, 2, 2, 4, 4, 7, 7, 12, 12, 15}; // Book 11 has escapes.

static void quantize(const hme_aac *aac, channel_t *c, const unit_t *u)
{
  const float up = u->scale < 0 ? 0 : aac->inverse34[u->scale];
  for (uint32_t k = u->start; k < u->start + u->size; ++k)
  {
    const int32_t q = (int32_t)(c->power34[k] * up + ROUNDING);
    c->q[k] = (int16_t)(c->x[k] < 0 ? -q : q);
  }
}

static int32_t find_largest(const channel_t *c, const unit_t *u)
{
  int32_t largest = 0;
  for (uint32_t k = u->start; k < u->start + u->size; ++k)
    largest = abs(c->q[k]) > largest ? abs(c->q[k]) : largest;
  return largest;
}

// Units that have become zero since the scalefactors were chosen need none, unless their neighbors are too far
// apart for one step.
static void drop_scales(channel_t *c, uint32_t count)
{
  uint32_t next = 0; // The first unit after the last one that is not zero
  for (uint32_t i = 0; i <= count; ++i)
  {
    if (i < count && (c->units[i].scale < 0 || !find_largest(c, &c->units[i])))
      continue;
    if (i == count || !next || abs(c->units[i].scale - c->units[next - 1].scale) <= 60)
      for (uint32_t k = next; k < i; ++k)
        c->units[k].scale = -1;
    next = i + 1;
  }
}

// The bits of a unit in every book
static void count_bits(const hme_aac *aac, const channel_t *c, const unit_t *u, uint32_t *bits)
{
  for (uint32_t book = 0; book < ALL_BOOKS; ++book)
    bits[book] = UNUSABLE;
  if (u->is_noise)
  {
    bits[NOISE_BOOK] = 3; // About what the loudness takes
    return;
  }
  const int32_t largest = find_largest(c, u);
  uint64_t quads = 0, pairs = 0, large = 0;
  uint32_t escapes = 0;
  for (uint32_t k = u->start; k < u->start + u->size; k += 2)
  {
    const int16_t *q = c->q + k;
    if (largest <= 2 && k % 4 == 0)
      quads += aac->quad_bits[125 * q[0] + 25 * q[1] + 5 * q[2] + q[3] + 312];
    if (largest <= 7)
      pairs += aac->pair_bits[15 * q[0] + q[1] + 112];
    if (largest > 2)
      large += aac->large_bits[pair_symbol(q[0], q[1], &escapes)];
  }
  // Zeros need no book, but they may go along with their neighbors if that saves a section. Then they have a
  // scalefactor, the same as before.
  if (!largest && u->scale < 0)
    bits[0] = 0;
  for (uint32_t book = 1; book < BOOKS; ++book)
    if ((largest <= book_largest[book] || book == 11) && (largest > 2 || book < 9)) // 9 to 11 never suit small values.
      bits[book] = (uint32_t)((book < 5 ? quads : book < 9 ? pairs : large) >> 16 * ((book - 1) % 4) & 65535) +
                   escapes + !largest;
}

// Finds the cheapest sections: runs of units with the same book.
static void choose_books(const hme_aac *aac, channel_t *c, uint32_t count, uint32_t is_short)
{
  const uint32_t header = is_short ? 7 : 9;
  for (uint32_t start = 0, end; start < count; start = end)
  {
    uint32_t cost[ALL_BOOKS], best = 0;
    uint8_t from[MAX_UNITS][ALL_BOOKS], best_book = 0;
    for (end = start; end < count && c->units[end].group == c->units[start].group; ++end)
    {
      uint32_t bits[ALL_BOOKS], next_best = UINT32_MAX;
      uint8_t next_book = 0;
      count_bits(aac, c, &c->units[end], bits);
      for (uint8_t book = 0; book < ALL_BOOKS; ++book)
      {
        const uint32_t is_new = end == start || best + header < cost[book];
        from[end][book] = is_new ? best_book : book;
        cost[book] = (is_new ? best + header : cost[book]) + bits[book];
        if (cost[book] < next_best)
        {
          next_best = cost[book];
          next_book = book;
        }
      }
      best = next_best;
      best_book = next_book;
    }
    for (uint32_t i = end; i-- > start;)
    {
      c->units[i].book = best_book;
      best_book = from[i][best_book];
    }
  }
}

// Quantizes once more, now that the books are known: where a value is about between two others, the error of the
// smaller one may be worth the bits that it saves.
static void refine(const hme_aac *aac, channel_t *c, uint32_t count, float lambda)
{
  for (uint32_t i = 0; i < count; ++i)
  {
    const unit_t *u = &c->units[i];
    if (!u->book || u->scale < 0)
      continue;
    static const uint8_t places[3][4] = {{125, 25, 5, 1}, {15, 1, 15, 1}, {17, 1, 17, 1}};
    const uint32_t kind = (u->book - 1) / 4, shift = 16 * ((u->book - 1) % 4), tuple = kind ? 2 : 4;
    const uint64_t *table = kind == 0 ? aac->quad_bits + 312 : kind == 1 ? aac->pair_bits + 112 : aac->large_bits;
    const float up = aac->inverse34[u->scale], down = aac->step[u->scale], price = DOUBT_PRICE * lambda / u->weight;
    const int32_t limit = book_largest[u->book];
    for (uint32_t k = u->start; k < u->start + u->size; k += 4)
    {
      const vfloat y = AT(c->power34 + k) * up;
      const vint whole = __builtin_convertvector(y, vint);
      const vfloat part = y - __builtin_convertvector(whole, vfloat);
      const vint rounded = whole - (vint)(part > DOUBT_LOW);
      const vint doubt = (vint)(part > DOUBT_LOW) & ((vint)(part < DOUBT_HIGH) | (vint)(whole == 0)) &
                         (vint)(rounded <= limit);
      int32_t value[4], step[4];
      for (uint32_t j = 0; j < 4; ++j)
        value[j] = rounded[j] <= limit ? rounded[j] : abs(c->q[k + j]);
      for (uint32_t t = 0; t < 4 && (doubt[0] | doubt[1] | doubt[2] | doubt[3]); t += tuple)
      {
        int32_t symbol = 0;
        for (uint32_t j = t; j < t + tuple; ++j)
        {
          step[j] = kind < 2 && c->x[k + j] < 0 ? -places[kind][j] : places[kind][j];
          symbol += step[j] * (value[j] > 15 ? 16 : value[j]);
        }
        for (uint32_t j = t; j < t + tuple; ++j)
          if (doubt[j])
          {
            const float x = fabsf(c->x[k + j]);
            const float high = x - aac->power43[rounded[j]] * down, low = x - aac->power43[whole[j]] * down;
            const int32_t saved = (int32_t)(table[symbol] >> shift & 65535) -
                                  (int32_t)(table[symbol - step[j]] >> shift & 65535);
            if (low * low - high * high < price * saved)
            {
              symbol -= step[j];
              value[j] = whole[j];
            }
          }
      }
      for (uint32_t j = 0; j < 4; ++j)
        c->q[k + j] = (int16_t)(c->x[k + j] < 0 ? -value[j] : value[j]);
    }
  }
}

// ---------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------
static void put_code(const hme_aac *aac, writer_t *w, uint32_t book, uint32_t symbol)
{
  const uint32_t code = aac->codes[book][symbol];
  put(w, code >> 8, code & 255);
}

static void put_window(writer_t *w, const element_t *e, uint32_t bands)
{
  put(w, 0, 1);
  put(w, e->sequence, 2);
  put(w, e->shape, 1);
  if (e->sequence == EIGHT_SHORT)
  {
    put(w, bands, 4);
    for (uint32_t g = 0; g < e->groups; ++g)
      for (uint32_t i = 0; i < e->group_size[g]; ++i)
        if (g || i)
          put(w, i > 0, 1); // Whether the window is in the group of the one before
  }
  else
  {
    put(w, bands, 6);
    put(w, 0, 1); // No prediction from the last frame
  }
}

static void put_sections(writer_t *w, const element_t *e, const channel_t *c, uint32_t bands)
{
  const uint32_t length_bits = e->sequence == EIGHT_SHORT ? 3 : 5, longest = (1u << length_bits) - 1;
  for (uint32_t g = 0; g < e->groups; ++g)
  {
    const unit_t *units = c->units + g * e->bands;
    for (uint32_t start = 0, end; start < bands; start = end)
    {
      for (end = start; end < bands && units[end].book == units[start].book;)
        ++end;
      put(w, units[start].book, 4);
      uint32_t left = end - start;
      for (; left >= longest; left -= longest)
        put(w, longest, length_bits);
      put(w, left, length_bits);
    }
  }
}

// Writes the scalefactors after the first one, and the loudness of the bands that are noise.
static void put_scales(const hme_aac *aac, writer_t *w, const element_t *e, const channel_t *c, int32_t scale)
{
  int32_t noise = scale - 90;
  uint32_t is_first_noise = 1;
  for (uint32_t i = 0; i < e->unit_count; ++i)
  {
    const unit_t *u = &c->units[i];
    if (u->book == NOISE_BOOK)
    {
      const int32_t limit = is_first_noise ? 255 : 60;
      int32_t change = u->noise - noise;
      change = change < -limit ? -limit : change > limit ? limit : change;
      if (is_first_noise)
        put(w, change + 256, 9);
      else
        put_code(aac, w, 11, 60 + change);
      is_first_noise = 0;
      noise += change;
    }
    else if (u->book)
    {
      const int32_t next = u->scale < 0 ? scale : u->scale;
      put_code(aac, w, 11, 60 + next - scale);
      scale = next;
    }
  }
}

static void put_unit(const hme_aac *aac, writer_t *w, const channel_t *c, const unit_t *u)
{
  static const uint8_t places[BOOKS] = {0, 3, 3, 3, 3, 9, 9, 8, 8, 13, 13, 17};
  const uint32_t tuple = u->book < 5 ? 4 : 2, has_signs = u->book < 3 || u->book == 5 || u->book == 6;
  for (uint32_t k = u->start; k < u->start + u->size; k += tuple)
  {
    const int16_t *q = c->q + k;
    int32_t symbol = 0;
    for (uint32_t j = 0; j < tuple; ++j)
    {
      const int32_t value = abs(q[j]) > 16 ? 16 : abs(q[j]);
      symbol = symbol * places[u->book] + (has_signs && q[j] < 0 ? -value : value);
    }
    put_code(aac, w, u->book - 1, symbol + (has_signs ? 40 : 0));
    for (uint32_t j = 0; j < tuple; ++j)
      if (q[j] && !has_signs)
        put(w, q[j] < 0, 1);
    for (uint32_t j = 0; j < tuple; ++j)
      if (abs(q[j]) > 15)
      {
        const uint32_t size = 31 - __builtin_clz(abs(q[j]));
        put(w, (1u << (size - 3)) - 2, size - 3);
        put(w, abs(q[j]) - (1 << size), size);
      }
  }
}

static void put_channel(const hme_aac *aac, writer_t *w, const element_t *e, const channel_t *c, uint32_t bands)
{
  int32_t scale = 0;
  for (uint32_t i = e->unit_count; i-- > 0;)
    scale = c->units[i].scale < 0 ? scale : c->units[i].scale;
  put(w, scale, 8);
  if (e->channels == 1)
    put_window(w, e, bands);
  put_sections(w, e, c, bands);
  put_scales(aac, w, e, c, scale);
  put(w, 0, 1); // No pulses
  put(w, e->filter.order != 0, 1);
  if (e->filter.order)
  {
    put(w, 1, 2); // One filter
    put(w, 1, 1); // of 4 bits for each coefficient
    put(w, aac->longs.count - e->filter.start, 6);
    put(w, e->filter.order, 5);
    put(w, 0, 2); // that runs upward and has all 4 bits.
    for (uint32_t i = 0; i < e->filter.order; ++i)
      put(w, e->filter.index[i] & 15, 4);
  }
  put(w, 0, 1); // No gain control
  for (uint32_t i = 0; i < e->unit_count; ++i)
    if (c->units[i].book && c->units[i].book != NOISE_BOOK)
      put_unit(aac, w, c, &c->units[i]);
}

static uint32_t put_frame(const hme_aac *aac, uint8_t *out)
{
  writer_t w = {.out = out, .room = hme_aac_max_packet(aac)};
  for (uint32_t i = 0; i < aac->elements; ++i)
  {
    const element_t *e = &aac->element[i];
    const channel_t *c = &aac->channel[e->first];
    const uint32_t pair = e->channels == 2;
    uint32_t bands = 0, any = 0, all = 1;
    for (uint32_t k = 0; k < e->unit_count; ++k)
      if (c[0].units[k].book || (pair && c[1].units[k].book))
      {
        bands = c[0].units[k].band >= bands ? c[0].units[k].band + 1 : bands;
        any |= e->ms[k];
        all &= e->ms[k];
      }
    put(&w, e->kind, 3);
    put(&w, e->tag, 4);
    if (pair)
    {
      put(&w, 1, 1); // Both channels have the same window.
      put_window(&w, e, bands);
      put(&w, any + (any & all), 2);
      for (uint32_t k = 0; any && !all && k < e->unit_count; ++k)
        if (c[0].units[k].band < bands)
          put(&w, e->ms[k], 1);
    }
    for (uint32_t j = 0; j < e->channels; ++j)
      put_channel(aac, &w, e, &c[j], bands);
  }
  put(&w, END, 3);
  put(&w, 0, (8 - w.count) % 8);
  return w.size;
}

// ---------------------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------------------

// Chooses all scalefactors for a level. Returns the estimated bits.
static float plan(hme_aac *aac, float level)
{
  float bits = 16;
  for (uint32_t i = 0; i < aac->elements; ++i)
  {
    const element_t *e = &aac->element[i];
    bits += 40;
    for (uint32_t j = 0; j < e->channels; ++j)
      bits += choose_scales(aac, &aac->channel[e->first + j], e->unit_count, exp2_1(level));
  }
  return bits * aac->ratio;
}

// Changes the level until the plan takes about the wanted bits, if there is such a level. Returns what it takes.
static float approach(hme_aac *aac, float *level, float bits, float wanted)
{
  float slope = 0.35f * wanted; // Bits for each unit of the level
  for (uint32_t i = 0; i < 10 && fabsf(bits - wanted) > 0.03f * wanted; ++i)
  {
    const float step = lesser(greater((bits - wanted) / slope, -3), 3);
    const float next = lesser(greater(*level + step, LOWEST), HIGHEST), change = next - *level;
    if (change == 0)
      break;
    const float now = plan(aac, next);
    slope = lesser(greater((bits - now) / change, 0.15f * wanted), 2 * wanted);
    *level = next;
    bits = now;
  }
  return bits;
}

// Quantizes as planned, and writes the frame. Returns its size.
static uint32_t finish(hme_aac *aac, float level, uint8_t *out)
{
  for (uint32_t i = 0; i < aac->elements; ++i)
  {
    const element_t *e = &aac->element[i];
    for (uint32_t j = 0; j < e->channels; ++j)
    {
      channel_t *c = &aac->channel[e->first + j];
      for (uint32_t k = 0; k < e->unit_count; ++k)
        quantize(aac, c, &c->units[k]);
      choose_books(aac, c, e->unit_count, e->sequence == EIGHT_SHORT);
      refine(aac, c, e->unit_count, exp2_1(level));
      drop_scales(c, e->unit_count);
      choose_books(aac, c, e->unit_count, e->sequence == EIGHT_SHORT);
    }
  }
  return put_frame(aac, out);
}

// Leaves nothing to write but the frame itself, which always fits.
static void give_up(hme_aac *aac)
{
  for (uint32_t i = 0; i < aac->elements; ++i)
    aac->element[i].filter.order = 0;
  for (uint32_t i = 0; i < aac->channels; ++i)
    for (uint32_t k = 0; k < MAX_UNITS; ++k)
    {
      aac->channel[i].units[k].scale = -1;
      aac->channel[i].units[k].is_noise = 0;
    }
}

uint32_t hme_aac_encode(hme_aac *aac, const float *const *samples, uint8_t *out)
{
  for (uint32_t i = 0; i < aac->channels; ++i)
  {
    float *history = aac->channel[i].samples;
    memmove(history, history + LONG, 2 * LONG * sizeof *history);
    for (uint32_t k = 0; k < LONG; ++k)
    {
      const float x = samples[i][k];
      history[2 * LONG + k] = x != x ? 0 : lesser(greater(x, -16), 16);
    }
  }
  for (uint32_t i = 0; i < aac->elements; ++i)
  {
    element_t *e = &aac->element[i];
    const uint32_t was_short = e->sequence == EIGHT_SHORT;
    uint32_t is_short = e->next_short;
    analyze(aac, e);
    is_short |= was_short & e->next_short; // No long window fits between two short ones.
    e->sequence = is_short ? EIGHT_SHORT : was_short ? LONG_STOP : e->next_short ? LONG_START : ONLY_LONG;
    e->last_shape = e->shape;
    e->shape = 0;
    prepare(aac, e);
  }

  // The usual level, a bit higher or lower as the reservoir is emptier or fuller than half. It is changed only if the
  // reservoir would run over, or give too much to a single frame.
  const float average = aac->bits_per_frame, most = average + DRAIN * aac->fill;
  const float least = average + aac->fill - aac->capacity;
  const float lean = aac->capacity > 0 ? 0.5f - aac->fill / aac->capacity : 0;
  const float planned = greater(aac->slow + PULL * lean, LOWEST);
  float level = planned, bits = plan(aac, level);
  if (!aac->started && bits > 0.1f * average) // The first sound tells what is usual.
  {
    bits = approach(aac, &level, bits, 1.2f * average);
    aac->started = 1;
  }
  if (bits < least)
    bits = approach(aac, &level, bits, least);
  if (bits > most)
    bits = approach(aac, &level, bits, most);
  if (level != planned)
    aac->slow = level - PULL * lean;

  // What was estimated may still turn out to be too large.
  const float limit = lesser(8 * hme_aac_max_packet(aac), average + aac->fill);
  uint32_t size = finish(aac, level, out);
  for (uint32_t tries = 1; 8 * size > limit && tries < 10; ++tries)
  {
    level += tries;
    if (tries < 9)
      plan(aac, level);
    else
      give_up(aac);
    size = finish(aac, level, out);
  }
  const float used = 8 * size;
  if (used > 0.3f * average)
    aac->ratio += 0.1f * aac->ratio * (used / bits - 1);
  aac->slow = greater(aac->slow + PUSH * lean * lesser(1, used / average), LOWEST);
  aac->fill = greater(lesser(aac->fill + average - used, aac->capacity), 0);
  return size;
}

#pragma clang attribute pop
