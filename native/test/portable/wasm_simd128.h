// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Lets the compiler of any computer build the SIMD code, so that sanitizers can watch it. SIMDe does
// in plain C what each WebAssembly instruction does. See scripts/sanitize.sh.
#pragma once
#undef __wasm_simd128__ // Or SIMDe would look for the instructions themselves.
#define SIMDE_NO_NATIVE // The headers for x86 have the names that wasm_sse2.h defines.
#define SIMDE_ENABLE_NATIVE_ALIASES
#include <wasm/simd128.h>
#define __wasm_simd128__ 1
