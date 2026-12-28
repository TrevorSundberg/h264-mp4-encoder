// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
#include "guard.h"

#include <stdio.h>
#include <string.h>

// Here, the real ones are needed.
#undef malloc
#undef free

// With a sanitizer, the guard zones must not even be read, and new memory has no value yet.
#ifndef __has_feature
#define __has_feature(name) 0
#endif
#if __has_feature(address_sanitizer)
#include <sanitizer/asan_interface.h>
#define FORBID(at, size) __asan_poison_memory_region(at, size)
#define ALLOW(at, size) __asan_unpoison_memory_region(at, size)
#else
#define FORBID(at, size) ((void)0)
#define ALLOW(at, size) ((void)0)
#endif
#if __has_feature(memory_sanitizer)
#include <sanitizer/msan_interface.h>
#define FORGET(at, size) __msan_allocated_memory(at, size)
#else
#define FORGET(at, size) ((void)0)
#endif

#define GUARD 64
#define GUARD_BYTE 0xCB

int heap_fill, failures;
size_t live, allocations, fail_at;

void check(const char *name, int ok, long long detail)
{
  static const char *seen[64];
  if (ok)
  {
    return;
  }
  ++failures;
  for (size_t i = 0; i < sizeof(seen) / sizeof(*seen); ++i)
  {
    if (seen[i] && !strcmp(seen[i], name))
    {
      return;
    }
    if (!seen[i])
    {
      seen[i] = name;
      printf("FAIL %s (%lld)\n", name, detail);
      return;
    }
  }
}

// Layout: [real pointer, size] [guard] [block] [guard]
void *guarded(size_t align, size_t size)
{
  if (++allocations == fail_at || size > SIZE_MAX - align - 2 * GUARD - 2 * sizeof(size_t))
  {
    return NULL;
  }
  uint8_t *real = malloc(size + align + 2 * GUARD + 2 * sizeof(size_t));
  if (!real)
  {
    return NULL;
  }
  uint8_t *block = (uint8_t *)(((uintptr_t)real + 2 * sizeof(size_t) + GUARD + align - 1) & ~(uintptr_t)(align - 1));
  const size_t header[2] = {(size_t)(uintptr_t)real, size};
  memcpy(block - GUARD - sizeof(header), header, sizeof(header));
  memset(block - GUARD, GUARD_BYTE, GUARD);
  memset(block, heap_fill, size);
  memset(block + size, GUARD_BYTE, GUARD);
  FORBID(block - GUARD - sizeof(header), GUARD + sizeof(header));
  FORBID(block + size, GUARD);
  FORGET(block, size);
  ++live;
  return block;
}

static size_t guarded_size(const uint8_t *block)
{
  size_t header[2];
  ALLOW(block - GUARD - sizeof(header), GUARD + sizeof(header));
  memcpy(header, block - GUARD - sizeof(header), sizeof(header));
  ALLOW(block + header[1], GUARD);
  for (size_t i = 0; i < GUARD; ++i)
  {
    check("guard zone", (block - GUARD)[i] == GUARD_BYTE && (block + header[1])[i] == GUARD_BYTE, (long long)header[1]);
  }
  return header[1];
}

void guarded_free(void *pointer)
{
  if (pointer)
  {
    size_t real;
    guarded_size(pointer);
    memcpy(&real, (uint8_t *)pointer - GUARD - 2 * sizeof(size_t), sizeof(real));
    --live;
    free((void *)(uintptr_t)real);
  }
}

void *guarded_calloc(size_t count, size_t size)
{
  void *block = guarded(16, count * size);
  return block ? memset(block, 0, count * size) : NULL;
}

void *guarded_realloc(void *pointer, size_t size)
{
  void *block = guarded(16, size);
  if (block && pointer)
  {
    const size_t old = guarded_size(pointer);
    memcpy(block, pointer, old < size ? old : size);
    guarded_free(pointer);
  }
  return block;
}
