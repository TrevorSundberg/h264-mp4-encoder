# minih264

`minih264e.h` from https://github.com/lieff/minih264 at `5d2b0058143ae225a7eb9664bba1f7324ab4a098` (2026-12-09), public domain (CC0). Local changes are marked `[hme]`:

Speed:

- **WebAssembly SIMD.** `native/wasm_sse2.h` maps the existing SSE2 code path onto `wasm_simd128.h`. The hottest parts (SAD, motion search, intra 4x4, transform and quantization, deblocking, CAVLC and escape codes) are rewritten for WebAssembly, with the same output.
- **Less repeated work.** Skipped macroblocks are predicted once, rollbacks copy less, and candidates that cannot win are not measured. Chroma that is certain to quantize to zero is copied instead of transformed.
- **Stages.** Intra, inter and writing are functions of their own. As one function they competed for registers.
- **Rows on demand.** `row_callback` lets the caller convert colors one row of macroblocks at a time, while the row is in the cache.
- **More speeds.** 3 to 7 used to be the same as 2. Now they skip the fractional motion search where the whole-pixel match is good enough, and more so with each step up to 6. 8 and 9 do the same without deblocking. 0, 1, 2 and 10 are unchanged.
- **A motion search that does nothing twice.** It writes only the prediction that wins. At speed 0, which tries partitions, it also keeps the SADs per 8x8 block and vector, and takes half-pel samples from planes that it fills on demand. It decides exactly like upstream's.
- **Vectors of the previous picture.** At speeds 3 to 9 the motion search also starts from two of them, which makes files about 1% smaller at the same quality.

Features:

- **`H264E_begin_group`** makes groups of pictures independent, which is what lets separate workers encode them.
- **Color signaling.** The SPS carries a VUI with the color matrix, so players no longer guess it.
- **Level selection** accounts for the macroblock rate and the bitrate, and covers levels 5.2 to 6.2.

Fixes:

- The output buffer is sized for the true worst case. Upstream's 594 bytes per macroblock are not enough for noise at a low QP.
- The PPS no longer depends on the QP, because an MP4 holds only the first one.
- Flat blocks far from their prediction no longer overflow the 16-bit DC transform, which turned white areas black.
- Deblocking no longer reads outside `qpy2qpc` or its own arrays at picture edges, or uninitialized flags if it starts on a P frame.
- Exp-Golomb codes over 32 bits, which frames above 65536 macroblocks need, are written correctly.
- Slices are never empty, and keep their pending skip run.
- Rate control no longer overflows above 306 Mbit/s, and settles on the target bitrate faster, which matters for short videos and for workers.
- With only key frames, rate control reaches the target bitrate instead of a quarter of it.
- The skip test on cropped edges compares chroma with the right prediction.
- Horizontal motion vectors stay within the 2048 pixels that H.264 allows.
- Intra chroma prediction no longer calculates with the null pointers of missing neighbors. The output depended on what the compiler inlined.
- The denoise filter leaves frames alone that are too small for it.

To update: replace the file, reapply the changes (`git diff` against the commit above shows them), and run `npm test`, which compares the SIMD kernels and whole files with the plain C version, and feeds the encoder hostile input, and `scripts/sanitize.sh`.
