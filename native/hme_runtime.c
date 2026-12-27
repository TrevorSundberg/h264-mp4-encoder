// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// Keeps the library free of host imports, so instantiating it needs no import object.
// Not linked into the WASI command, which uses the real functions.
#include <stdint.h>
#include <string.h>

// Link-time optimization always links libc's stack-smashing support, whose constructor
// (__wasilibc_init_ssp) asks for a random guard value. Nothing here is compiled with stack
// protection, so the value is never used.
int32_t __imported_wasi_snapshot_preview1_random_get(int32_t buffer, int32_t size)
{
  memset((void *)(uintptr_t)buffer, 0x5A, (size_t)size);
  return 0;
}
