# Third-party code

h264-mp4-encoder is distributed under the [MIT License](LICENSE.md). It is written in [Tower](https://github.com/TrevorSundberg/tower), and its WebAssembly and JavaScript also contain the code below. All of it is in the public domain, or under the MIT License or the similar BSD License.

The MP4 muxer, AAC and Opus encoders, resampler, color conversion, SIMD kernels and public JavaScript API were developed for this project. Tower's SDK generates the JavaScript entry points and supplies their runtime. Version 1 also contained libmp4v2 (MPL 1.1). Version 2 does not.

## minih264

The H.264 encoder, ported to Tower.

- Source: https://github.com/lieff/minih264, commit `5d2b0058143ae225a7eb9664bba1f7324ab4a098`
- License: [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/) (public domain dedication)
- Location: `src/h264`. This version is under the MIT License like the rest of the package; CC0 allows that and asks for no notice.
- Modified: yes, extensively: rewritten in Tower, with a faster motion search, new SIMD kernels, more speeds and many fixes.

## Opus reference code

The Opus encoder is original, but the format prescribes many numbers that every encoder and decoder must have. `src/audio/opus.tower` has these from the text of RFC 6716 and from the reference code in it: tables of the bands, probabilities and limits, and constants of a few formulas.

- Source: https://www.rfc-editor.org/rfc/rfc6716
- License: BSD (3 clauses)

```
Copyright 1994-2011 IETF Trust, Xiph.Org, Skype Limited, Octasic,
                    Jean-Marc Valin, Timothy B. Terriberry,
                    CSIRO, Gregory Maxwell, Mark Borgerding,
                    Erik de Castro Lopo. All rights reserved.

This file is extracted from RFC6716. Please see that RFC for additional
information.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions
are met:

- Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.

- Redistributions in binary form must reproduce the above copyright
notice, this list of conditions and the following disclaimer in the
documentation and/or other materials provided with the distribution.

- Neither the name of Internet Society, IETF or IETF Trust, nor the
names of specific contributors, may be used to endorse or promote
products derived from this software without specific prior written
permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
``AS IS'' AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER
OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL,
EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR
PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF
LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING
NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

The AAC encoder is original too. The numbers in its tables are what ISO/IEC 14496-3 prescribes, so they are the same in every AAC encoder and decoder. They were read from the tables of [vo-aacenc](https://github.com/mstorsjo/vo-aacenc) (Apache License 2.0) and are stored in a form of our own. None of its code is included.

## Tower

The distributed WebAssembly includes Tower's foundation, its runtime and memory allocator, and standard library modules including `library.js`, `library.simd128`, `library.sse2`, `library.fft`, `library.mdct`, `library.resample` and `library.bit_writer`. The embedded decoder uses `library.wasm_unpack`, `library.embedded_text` and `library.inflate`.

The package includes JavaScript from the Tower SDK's `library/js/bridge.mjs`, `packed.mjs` and `worker.mjs`. The builder uses `library.build_text`, `library.javascript_package`, `library.packed_module` and `library.wasm_package` to generate the entries and pack the modules.

The separate demo and benchmark use `library.browser_output` with `bridge.mjs` and `await.mjs`. The tests use `library.browser_output`, `library.js_launchers`, `library.js.values`, `library.js.testing`, `library.js.assertions`, `library.js.test_runner` and `library.js.test_server`. The test build copies `bridge.mjs`, `worker.mjs` and `fibers.mjs` into `build/test/js/`.

- [Tower source](https://github.com/TrevorSundberg/tower), release pinned in `scripts/build/tower/MANIFEST`
- Copyright (c) 2026 Trevor Sundberg
- Modules contributed from h264-mp4-encoder retain Copyright (c) 2020-2026 Trevor Sundberg
- [MIT License](LICENSE.md)

## musl

Tower's standard library ports the single-precision math functions `log2f`, `exp2f`, `atanf` and `atan2f` and their error helpers from musl, as shipped in wasi-libc `1b72a152edb3` (wasi-sdk 35). The audio encoders use them, so they are in the WebAssembly.

- Source: https://musl.libc.org, files `src/math/log2f.c`, `log2f_data.c`, `exp2f.c`, `exp2f_data.c`, `atanf.c`, `atan2f.c`, `__math_*f.c`
- License: MIT

```
Copyright © 2005-2020 Rich Felker, et al.

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

`log2f` and `exp2f` come from Arm's optimized routines, under the same MIT terms:

```
Copyright (c) 2017-2018, Arm Limited.
SPDX-License-Identifier: MIT
```

`atanf` and `atan2f` come from FreeBSD's msun:

```
Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.

Developed at SunPro, a Sun Microsystems, Inc. business.
Permission to use, copy, modify, and distribute this
software is freely granted, provided that this notice
is preserved.
```

## wasi-libc

The command-line tool's WASI layer (`library.wasi` in Tower) follows wasi-libc's handling of preopened directories (`libc-bottom-half/sources/preopens.c`). None of wasi-libc's code is linked into any file of the package.

- Source: https://github.com/WebAssembly/wasi-libc, commit `1b72a152edb3`, as shipped in wasi-sdk 35
- License: MIT, one of the licenses it is offered under

```
Permission is hereby granted, free of charge, to any
person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the
Software without restriction, including without
limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software
is furnished to do so, subject to the following
conditions:

The above copyright notice and this permission notice
shall be included in all copies or substantial portions
of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF
ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED
TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A
PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT
SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR
IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
```

## Patents

H.264/AVC and AAC may be covered by patents in some countries. The licenses above cover copyright only and grant no patent rights.
