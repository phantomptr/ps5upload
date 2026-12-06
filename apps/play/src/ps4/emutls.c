/* PS5Upload Play - PS4 port: __emutls_get_address for the WebRTC library (rtc/, Rust std built
 * with emulated TLS, as on the PS5). OpenOrbis has none (neither its musl libc.a nor compiler-rt
 * builtins). The scheme is compiler-rt's emutls.c: each emulated thread-local variable gets an
 * index the first time any thread asks for it; each thread keeps an array of its own copies in a
 * libkernel pthread key, freed when the thread ends.
 * libkernel's pthread calls are FreeBSD's (pthread_key_t is an int there and in musl alike); no
 * pthread_once or mutex is used here, because musl's headers give those types other sizes than
 * libkernel's: the one-time set-up and the index assignment are atomics.
 * SPDX-License-Identifier: GPL-3.0-or-later */
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

int pthread_key_create(int *key, void (*destructor)(void *));
void *pthread_getspecific(int key);
int pthread_setspecific(int key, const void *value);
int sceKernelUsleep(unsigned int us);

typedef struct
{
    size_t size;
    size_t align;
    union
    {
        uintptr_t index; /* 0: not assigned yet */
        void *address;
    } object;
    void *value; /* the initial bytes, or NULL for zeros */
} emutls_control;

typedef struct
{
    uintptr_t skip_destructor_rounds;
    uintptr_t size; /* slots in data */
    void *data[];
} emutls_array;

static int key;
static int key_state; /* 0 none, 1 being made, 2 ready, 3 failed */
static uintptr_t next_index;

static void free_array(void *p)
{
    emutls_array *a = (emutls_array *)p;
    if (!a)
        return;
    for (uintptr_t i = 0; i < a->size; ++i)
        free(a->data[i]);
    free(a);
}

static int key_ready(void)
{
    int s = __atomic_load_n(&key_state, __ATOMIC_ACQUIRE);
    if (s == 0)
    {
        int zero = 0;
        if (__atomic_compare_exchange_n(&key_state, &zero, 1, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE))
        {
            s = pthread_key_create(&key, free_array) == 0 ? 2 : 3;
            __atomic_store_n(&key_state, s, __ATOMIC_RELEASE);
        }
    }
    while ((s = __atomic_load_n(&key_state, __ATOMIC_ACQUIRE)) == 1)
        sceKernelUsleep(100);
    return s == 2;
}

static uintptr_t index_of(emutls_control *c)
{
    uintptr_t i = __atomic_load_n(&c->object.index, __ATOMIC_ACQUIRE);
    if (i)
        return i;
    uintptr_t mine = __atomic_add_fetch(&next_index, 1, __ATOMIC_ACQ_REL);
    uintptr_t expected = 0;
    if (__atomic_compare_exchange_n(&c->object.index, &expected, mine, 0, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE))
        return mine;
    return expected; /* another thread assigned it first (this index stays unused) */
}

static void *new_object(const emutls_control *c)
{
    size_t align = c->align < sizeof(void *) ? sizeof(void *) : c->align;
    void *p = NULL;
    if (posix_memalign(&p, align, c->size ? c->size : 1) != 0)
        abort();
    if (c->value)
        memcpy(p, c->value, c->size);
    else
        memset(p, 0, c->size);
    return p;
}

void *__emutls_get_address(emutls_control *c)
{
    if (!key_ready())
        abort();
    const uintptr_t i = index_of(c);
    emutls_array *a = (emutls_array *)pthread_getspecific(key);
    if (!a || a->size < i)
    {
        uintptr_t n = a ? a->size : 0;
        uintptr_t want = i + 16;
        emutls_array *b = (emutls_array *)realloc(a, sizeof(emutls_array) + want * sizeof(void *));
        if (!b)
            abort();
        if (!a)
            b->skip_destructor_rounds = 0;
        memset(b->data + n, 0, (want - n) * sizeof(void *));
        b->size = want;
        a = b;
        if (pthread_setspecific(key, a) != 0)
            abort();
    }
    if (!a->data[i - 1])
        a->data[i - 1] = new_object(c);
    return a->data[i - 1];
}
