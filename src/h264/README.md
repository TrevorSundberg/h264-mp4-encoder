# The H.264 encoder

This folder is a complete H.264 video encoder. It takes pictures in YUV 4:2:0 and gives NAL units, the pieces that an
H.264 stream is made of. The rest of the package converts colors, writes the MP4 file and talks to JavaScript.

It is small enough to read in full. Start with `encoder.tower` and `macroblock.tower`; the numbers of sections and
tables in the comments are those of the H.264 standard (ITU-T H.264).

## What it supports

The output is Constrained Baseline profile, which practically every decoder plays.

| Part of the standard | What the encoder uses |
|---|---|
| Pictures | 8-bit 4:2:0, progressive; the size is a multiple of 16 inside, and cropping gives the exact size |
| Slices | I and P, one per picture, or as many as a size limit for NAL units needs |
| Intra prediction | 16x16 (vertical, horizontal, DC) and 4x4 (all nine modes; in P slices only at speeds 0 and 1) |
| Inter prediction | quarter-pel vectors, skipped macroblocks, 16x16 blocks, and 16x8, 8x16 and 8x8 at speed 0 |
| References | the previous picture, or one of up to 8 long-term references |
| Entropy coding | CAVLC |
| Deblocking | the filter of the standard, off at speeds 8 to 10 |
| Rate control | constant or variable quantizer, per picture or per macroblock, with a VBV model |
| Levels | chosen from size, macroblock rate and bitrate, up to 6.2 |
| Color | the matrix is signaled in the VUI |

It has no B slices, no CABAC, no 8x8 transform and no interlaced video: they are not part of this profile.

There are 11 speeds, 0 (best quality) to 10 (fastest). At speeds 0 and
1 an optional filter can reduce noise, by comparing with the previous picture, before encoding.

## The path of a frame

1. `H264E_encode` (`encoder.tower`) checks the input, picks the frame type and the references, and calls the noise
   filter if it is on. For a key frame it writes the parameter sets (`headers.tower`).
2. `rc_frame_start` (`rate_control.tower`) gives the frame a budget of bits and a quantizer.
3. `encode_slice` (`encoder.tower`) writes the slice header and goes over the macroblocks, row by row. Before each row
   it calls `row_callback`, if there is one, so that the caller can provide the pixels just in time.
4. `mb_encode` (`macroblock.tower`) handles one macroblock of 16x16 pixels:
   - `search.tower` looks for the best motion vectors in P slices, or decides to skip the macroblock;
   - `intra.tower` tries to predict it from its neighbors;
   - the cheaper prediction wins, by the difference of the pixels plus an estimate of the bits;
   - `inter.tower` or `intra.tower` predicts the chroma;
   - `mb_write` (`cavlc.tower`) transforms and quantizes what the prediction missed, writes it, and reconstructs the
     pixels exactly as a decoder will;
   - `mb_deblock` (`deblock.tower`) smooths the edges of the blocks.
5. `nal_end` (`nal.tower`) finishes the NAL unit: it inserts the escape bytes that keep start codes out of the data.
6. `rc_frame_end` (`rate_control.tower`) compares the size with the budget and adapts. The reconstructed picture
   becomes the reference of the next one.

The state that lives from frame to frame is `Encoder`; working memory is `Scratch` (both in `types.tower`). The caller
allocates both, with the sizes that `H264E_sizeof` returns. The encoder itself never allocates.

`H264E_begin_group` starts a group of pictures that does not depend on what came before. This is how several workers
can encode parts of one video.

## Files

| File | Contents |
|---|---|
| `encoder.tower` | the interface: memory layout, initialization, encoding of a frame |
| `types.tower` | parameters, state and constants |
| `macroblock.tower` | the steps for one macroblock |
| `search.tower` | motion search and the choice of partitions |
| `motion.tower` | arithmetic and prediction of motion vectors |
| `inter.tower` | motion compensation, and the half-pel planes of the search |
| `intra.tower` | choice of intra modes |
| `cavlc.tower` | transform, reconstruction and syntax of a macroblock |
| `deblock.tower` | edge strengths and thresholds of the deblocking filter |
| `headers.tower` | parameter sets and slice header |
| `nal.tower` | NAL units and the writing of syntax elements |
| `rate_control.tower` | quantizer and budget of bits |
| `standard.tower` | tables and rules of the standard, shared with the WebGPU encoder (`src/webgpu`) |
| `tables.tower` | the other constant tables |
| `kernels.tower` | the list of kernels, which picks the version for the build |
| `plain/`, `simd/` | the two versions of the kernels |

## Two builds from one source

Kernels are the small functions that take most of the time: block differences, interpolation, transforms, filters.
Each one exists twice. `simd/` uses the vector instructions of WebAssembly, for `simd.wasm`. `plain/` does without
them, for `scalar.wasm`, which runs where they are missing.

The constant `HME_SIMD` (`src/module/hme.tower`) says which build this is, and `comptime if` chooses while compiling:

```
comptime if HME_SIMD {
    // only in simd.wasm
} else {
    // only in scalar.wasm
}
```

The branch not taken leaves nothing in the module, so the choice costs no time when it runs. Most of it happens in
`kernels.tower`. A few larger parts also differ, such as the motion search and the deblocking driver. Both builds give
exactly the same output, bit for bit.

## What makes it fast

- **Kernels made for the machine.** The SIMD kernels handle up to 16 pixels per instruction. The plain ones handle
  eight pixels in a 64-bit integer where they can (`library.swar`).
- **No repeated work.** A skipped macroblock is predicted once. The search measures only candidates that can still
  win, and at speed 0 it remembers the differences of every 8x8 block that it has measured. Half-pel samples are
  computed the first time they are needed. Chroma that is certain to quantize to zero is copied, not transformed.
- **Good starting points.** At speeds 3 to 9 the search also starts from vectors of the previous picture. Files get
  about 1% smaller at the same quality.
- **Less precision where it does not pay.** Speeds 3 to 9 leave out the search between pixels where the match at whole
  pixels is good enough, and more often with each step up to 6.
- **Stages stay separate.** Search, intra decision and writing are functions that the compiler may not inline
  (`OptimizeNoInline`). In one large function they would compete for registers.
- **Data stays in the cache.** With `row_callback` a row of macroblocks is converted right before it is encoded.
- **Bits are collected in a word** and stored 32 at a time. The end of a NAL unit finds the escapes in one scan and
  moves each byte once.
- **Cheap addresses.** Filters read their samples at constant offsets from one pointer per row, which a WebAssembly
  load instruction can hold.

## Testing

```
npm run build
npm test
```

These programs cover this folder. The build compiles them, and `npm test` runs them with the others:

- `test/native/kernels.tower` compares the SIMD kernels with their plain versions, on random input.
- `test/native/inter.tower` does the same for the motion search and the decisions about a macroblock.
- `test/native/stress.tower` looks for overflows and reads of uninitialized memory, with hostile sizes and options.

`npm run test:sanitizers` also runs `test/native/encoder_hashes.tower`, which compares the encoded frames with known
hashes, for all speeds and many settings, in both builds.

`node build/test/run.mjs node kernels` runs only the tests of the kernels. A change that should not affect the output must
leave all hashes as they are.

This folder is under the [MIT License](../../LICENSE.md) like the rest of the package. It started as a port of minih264, which is in the public domain, see [THIRD_PARTY_LICENSES.md](../../THIRD_PARTY_LICENSES.md).
