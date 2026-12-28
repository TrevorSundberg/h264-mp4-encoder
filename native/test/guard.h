// Copyright (C) Trevor Sundberg, MIT License (see LICENSE.md)
//
// A heap for tests. Every allocation sits between guard zones and is filled with a known byte, and
// any of them can be made to fail.
#pragma once
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>

extern int heap_fill, failures;
extern size_t live, allocations, fail_at; // fail_at counts from 1; 0 never fails.

// Reports the first failure of each check, with a number that helps to find the case.
void check(const char *name, int ok, long long detail);

void *guarded(size_t align, size_t size);
void *guarded_calloc(size_t count, size_t size);
void *guarded_realloc(void *pointer, size_t size);
void guarded_free(void *pointer);

#define malloc(size) guarded(16, size)
#define calloc guarded_calloc
#define realloc guarded_realloc
#define aligned_alloc guarded
#define free guarded_free
