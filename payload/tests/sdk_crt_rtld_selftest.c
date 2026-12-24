/* Closing libraries (third_party/sdk-crt/rtld.c), run on the host under ASan: a payload's libraries are
 * closed once each, the last one first, also after one of them was closed on its own (dlclose), and
 * nothing already freed is read on the way: closing one takes it off its parent's list, and the loop over
 * that list went on from the freed entry. */
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef struct rtld_lib_seq {
    struct rtld_lib *lib;
    struct rtld_lib_seq *next, *prev;
} rtld_lib_seq_t;
/* As in rtld.h (its headers clash with libc's). */
typedef struct rtld_lib {
    int (*open)(struct rtld_lib *);
    int (*init)(struct rtld_lib *, int, char **, char **);
    void *(*sym2addr)(struct rtld_lib *, const char *);
    const char *(*addr2sym)(struct rtld_lib *, void *);
    int (*fini)(struct rtld_lib *);
    int (*close)(struct rtld_lib *);
    void (*destroy)(struct rtld_lib *);
    char soname[1024];
    void *mapbase;
    unsigned long mapsize;
    int refcnt;
    struct rtld_lib *parent;
    struct {
        rtld_lib_seq_t *head, *tail;
    } children;
} rtld_lib_t;
int __rtld_init(void);
int __rtld_lib_open(rtld_lib_t *);
int __rtld_lib_close(rtld_lib_t *);
int __rtld_lib_append_dep(rtld_lib_t *, rtld_lib_t *);

/* What rtld.c takes from the rest of the start-up code. */
void *kernel_dynlib_dlsym(int pid, unsigned handle, const char *name) {
    (void)pid, (void)handle;
    return dlsym(RTLD_DEFAULT, name);
}
long __crt_syscall(long n, ...) { return (void)n, -1; }
int __rtld_sprx_init(void) { return 0; }
int __rtld_so_init(void) { return 0; }
int __rtld_payload_init(void) { return 0; }
int __rtld_dlfcn_init(void) { return 0; }
void *__rtld_so_new(void *a, const char *b) { return (void)a, (void)b, NULL; }
void *__rtld_sprx_new(void *a, const char *b) { return (void)a, (void)b, NULL; }

static char order[64];
static int do_open(rtld_lib_t *l) { return (void)l, 0; }
static int do_close(rtld_lib_t *l) { return strcat(order, l->soname), 0; }

static void make(rtld_lib_t *l, rtld_lib_t *parent, const char *name) {
    memset(l, 0, sizeof *l);
    l->open = do_open;
    l->close = do_close;
    l->parent = parent;
    strcpy(l->soname, name);
    if (__rtld_lib_open(l) != 0 || (parent && __rtld_lib_append_dep(parent, l) != 0)) abort();
}

static int failures;
/* The payload P with libraries a, b, c; `alone` (or none) is closed by itself first. */
static void run(int alone, const char *want) {
    static rtld_lib_t p, lib[3];
    make(&p, NULL, "P");
    make(&lib[0], &p, "a");
    make(&lib[1], &p, "b");
    make(&lib[2], &p, "c");
    order[0] = 0;
    int ok = alone < 0 || __rtld_lib_close(&lib[alone]) == 0;
    ok = ok && __rtld_lib_close(&p) == 0 && strcmp(order, want) == 0 && !p.children.head && !p.children.tail;
    printf("  %s closed %s, wanted %s\n", ok ? "PASS" : "FAIL", order, want);
    if (!ok) failures++;
}

int main(void) {
    if (__rtld_init() != 0) return puts("FAIL init"), 1;
    run(-1, "cbaP");
    run(0, "acbP");
    run(1, "bcaP");
    run(2, "cbaP");
    puts(failures ? "sdk_crt_rtld selftest: FAILED" : "sdk_crt_rtld selftest: ok");
    return failures != 0;
}
