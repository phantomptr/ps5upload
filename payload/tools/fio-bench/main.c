/* ps5u-fiobench: how fast a PS5 drive reads and writes one large file, each way we could do it.
 * A standalone payload (sent on its own to the console's loader; never embedded in or linked into the
 * helper). Plain POSIX calls only: open, pread, pwrite, fsync, ftruncate, with and without O_DIRECT.
 *
 * It works only inside <drive>/ps5upload/tests/fio/ on the drives named below, reads the file the
 * caller put there (FIO_SRC) and writes, then removes, its own bench-*.tmp files. Results go to
 * /data/ps5upload/tests/fio/bench.log, one line a test, ending with "DONE". See README.md. */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

#define LOG_PATH "/data/ps5upload/tests/fio/bench.log"
#define MIB (1024ull * 1024ull)
#define READ_BYTES (8192ull * MIB)
#define WRITE_BYTES (6144ull * MIB)
#define ALIGN 65536u
#define MAX_THREADS 8

static FILE *g_log;

static void say(const char *fmt, ...) {
    va_list ap;
    if (!g_log) return;
    va_start(ap, fmt);
    vfprintf(g_log, fmt, ap);
    va_end(ap);
    fputc('\n', g_log);
    fflush(g_log);
    fsync(fileno(g_log));
}

static uint64_t now_us(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000ull + (uint64_t)ts.tv_nsec / 1000ull;
}

typedef struct {
    int fd, write, sync_every; /* sync_every: fsync after this many MiB written by this job (0: only at the end) */
    uint64_t total, piece;
    uint64_t next;             /* shared cursor, bytes */
    uint64_t since_sync;
    pthread_mutex_t mu;
    const uint8_t *src;        /* what a write writes (piece bytes) */
    int err;
    uint64_t io_us;            /* summed over threads */
} job_t;

static void *job_main(void *arg) {
    job_t *j = arg;
    void *mem = NULL;
    uint8_t *buf;
    if (posix_memalign(&mem, ALIGN, (size_t)j->piece) != 0) {
        __atomic_store_n(&j->err, ENOMEM, __ATOMIC_RELAXED);
        return NULL;
    }
    buf = mem;
    if (j->write) memcpy(buf, j->src, (size_t)j->piece);
    for (;;) {
        uint64_t off, len, t0;
        ssize_t k;
        int do_sync = 0;
        if (__atomic_load_n(&j->err, __ATOMIC_RELAXED)) break;
        off = __atomic_fetch_add(&j->next, j->piece, __ATOMIC_RELAXED);
        if (off >= j->total) break;
        len = j->total - off < j->piece ? j->total - off : j->piece;
        t0 = now_us();
        k = j->write ? pwrite(j->fd, buf, (size_t)len, (off_t)off) : pread(j->fd, buf, (size_t)len, (off_t)off);
        if (k != (ssize_t)len) {
            __atomic_store_n(&j->err, k < 0 ? errno : EIO, __ATOMIC_RELAXED);
            break;
        }
        if (j->write && j->sync_every) {
            pthread_mutex_lock(&j->mu);
            j->since_sync += len;
            if (j->since_sync >= (uint64_t)j->sync_every * MIB) {
                j->since_sync = 0;
                do_sync = 1;
            }
            pthread_mutex_unlock(&j->mu);
            if (do_sync && fsync(j->fd) != 0) __atomic_store_n(&j->err, errno, __ATOMIC_RELAXED);
        }
        __atomic_add_fetch(&j->io_us, now_us() - t0, __ATOMIC_RELAXED);
    }
    free(mem);
    return NULL;
}

/* One test. `fresh`: the file is removed first and sized with ftruncate (a new file); otherwise an
 * existing one is written over. */
static void run(const char *drive, const char *name, const char *path, int write, int direct, unsigned piece_mib,
                unsigned threads, int sync_every, int fresh, const uint8_t *src) {
    job_t j;
    pthread_t th[MAX_THREADS];
    int started[MAX_THREADS] = { 0 }, flags, open_errno = 0;
    unsigned i;
    uint64_t t0, t1, t2;
    struct stat st;
    memset(&j, 0, sizeof j);
    pthread_mutex_init(&j.mu, NULL);
    j.write = write;
    j.piece = piece_mib * MIB;
    j.total = write ? WRITE_BYTES : READ_BYTES;
    j.sync_every = sync_every;
    j.src = src;
    if (write && fresh) unlink(path);
    flags = (write ? O_WRONLY | O_CREAT : O_RDONLY) | (direct ? O_DIRECT : 0);
    j.fd = open(path, flags, 0644);
    if (j.fd < 0) {
        say("%s %-28s open failed: errno %d", drive, name, errno);
        return;
    }
    if (!write) {
        if (fstat(j.fd, &st) != 0 || (uint64_t)st.st_size < j.total) j.total = fstat(j.fd, &st) == 0 ? (uint64_t)st.st_size / j.piece * j.piece : 0;
    } else if (fresh && ftruncate(j.fd, (off_t)j.total) != 0) {
        open_errno = errno;
    }
    if (!j.total) {
        say("%s %-28s nothing to read at %s", drive, name, path);
        close(j.fd);
        return;
    }
    t0 = now_us();
    for (i = 1; i < threads && i < MAX_THREADS; i++) started[i] = pthread_create(&th[i], NULL, job_main, &j) == 0;
    job_main(&j);
    for (i = 1; i < threads && i < MAX_THREADS; i++)
        if (started[i]) pthread_join(th[i], NULL);
    t1 = now_us();
    if (write && fsync(j.fd) != 0 && !j.err) j.err = errno;
    t2 = now_us();
    close(j.fd);
    if (j.err)
        say("%s %-28s FAILED errno %d after %llu ms (ftruncate errno %d)", drive, name, j.err, (unsigned long long)((t2 - t0) / 1000), open_errno);
    else
        say("%s %-28s %5llu MiB/s  (%llu MiB in %llu ms, last fsync %llu ms, in the calls %llu ms over %u threads)", drive, name,
            (unsigned long long)(j.total / MIB * 1000000ull / (t2 - t0 ? t2 - t0 : 1)), (unsigned long long)(j.total / MIB),
            (unsigned long long)((t2 - t0) / 1000), (unsigned long long)((t2 - t1) / 1000), (unsigned long long)(j.io_us / 1000), threads);
    pthread_mutex_destroy(&j.mu);
}


/* How fast the cores this process is given run: `n` threads at once, each timing a chain of dependent
 * adds for 200 ms. A PS5 at the home screen keeps half its cores at a low clock, and a thread that
 * lands on one does everything several times slower. Million steps a second, one figure a thread. */
static void *cpu_main(void *arg) {
    uint64_t *out = arg, t0 = now_us(), t, n = 0, x = 1;
    do {
        uint32_t i;
        for (i = 0; i < 2000000u; i++) x += (x >> 3) ^ i;
        n += 2000000u;
        t = now_us() - t0;
    } while (t < 200000u);
    *out = (n * 1000000ull / t) / 1000000ull + (x & 0); /* x: so the chain is not dropped */
    return NULL;
}

static void cpu_probe(const char *label, unsigned n) {
    pthread_t th[MAX_THREADS];
    uint64_t r[MAX_THREADS] = { 0 };
    int started[MAX_THREADS] = { 0 };
    char line[256];
    unsigned i, at = 0;
    if (n > MAX_THREADS) n = MAX_THREADS;
    for (i = 1; i < n; i++) started[i] = pthread_create(&th[i], NULL, cpu_main, &r[i]) == 0;
    cpu_main(&r[0]);
    for (i = 1; i < n; i++)
        if (started[i]) pthread_join(th[i], NULL);
    line[0] = '\0';
    for (i = 0; i < n; i++) at += (unsigned)snprintf(line + at, sizeof line - at, " %llu", (unsigned long long)r[i]);
    say("%s cpu x%u (million steps/s a thread):%s", label, n, line);
}

static void drive(const char *label, const char *dir, const char *src_name, const uint8_t *src) {
    char in[512], out[512];
    snprintf(in, sizeof in, "%s/%s", dir, src_name);
    snprintf(out, sizeof out, "%s/bench-w.tmp", dir);
    mkdir(dir, 0777);
    say("--- %s (%s)", label, dir);
    cpu_probe(label, 1);
    cpu_probe(label, 8);
#ifdef FIO_FULL
    /* reads of the caller's file */
    run(label, "read direct 1M x1", in, 0, 1, 1, 1, 0, 0, src);
    run(label, "read direct 1M x4", in, 0, 1, 1, 4, 0, 0, src);
    run(label, "read direct 1M x8", in, 0, 1, 1, 8, 0, 0, src);
    run(label, "read direct 4M x4", in, 0, 1, 4, 4, 0, 0, src);
    run(label, "read direct 8M x1", in, 0, 1, 8, 1, 0, 0, src);
    run(label, "read direct 8M x4", in, 0, 1, 8, 4, 0, 0, src);
    run(label, "read direct 8M x8", in, 0, 1, 8, 8, 0, 0, src);
    run(label, "read cached 4M x1", in, 0, 0, 4, 1, 0, 0, src);
    run(label, "read cached 4M x4", in, 0, 0, 4, 4, 0, 0, src);
    /* writes of our own file */
    run(label, "write cached 4M x1 sync64 new", out, 1, 0, 4, 1, 64, 1, src);
    run(label, "write cached 4M x4 sync64 new", out, 1, 0, 4, 4, 64, 1, src);
    run(label, "write cached 8M x1 new", out, 1, 0, 8, 1, 0, 1, src);
    run(label, "write direct 1M x1 new", out, 1, 1, 1, 1, 0, 1, src);
    run(label, "write direct 8M x1 new", out, 1, 1, 8, 1, 0, 1, src);
    run(label, "write direct 16M x1 new", out, 1, 1, 16, 1, 0, 1, src);
    run(label, "write direct 8M x2 new", out, 1, 1, 8, 2, 0, 1, src);
    run(label, "write direct 8M x4 new", out, 1, 1, 8, 4, 0, 1, src);
    run(label, "write direct 8M x1 over", out, 1, 1, 8, 1, 0, 0, src);
    run(label, "write cached 4M x1 sync64 over", out, 1, 0, 4, 1, 64, 0, src);
#else
    /* the short list (about a minute a drive): what the long one showed to matter */
    (void)in;
    run(label, "write cached 4M x1 sync64 new", out, 1, 0, 4, 1, 64, 1, src);
    run(label, "write direct 8M x1 new", out, 1, 1, 8, 1, 0, 1, src);
    run(label, "write direct 8M x1 over", out, 1, 1, 8, 1, 0, 0, src);
    run(label, "read direct 8M x4 (own file)", out, 0, 1, 8, 4, 0, 0, src);
    run(label, "read cached 4M x1 (own file)", out, 0, 0, 4, 1, 0, 0, src);
    cpu_probe(label, 8);
#endif
    unlink(out);
}

int main(void) {
    void *mem = NULL;
    uint8_t *src;
    uint64_t x = 0x9e3779b97f4a7c15ull;
    size_t i, n = 16 * MIB;
    g_log = fopen(LOG_PATH, "w");
    if (!g_log) return 1;
    say("ps5u-fiobench 2: reads %llu MiB of the source, writes %llu MiB", (unsigned long long)(READ_BYTES / MIB),
        (unsigned long long)(WRITE_BYTES / MIB));
    if (posix_memalign(&mem, ALIGN, n) != 0) {
        say("no memory");
        return 1;
    }
    src = mem;
    for (i = 0; i < n; i += 8) { /* not compressible, in case a drive cares */
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        memcpy(src + i, &x, 8);
    }
    drive("m2", "/mnt/ext1/ps5upload/tests/fio", "base.bin", src);
    drive("internal", "/data/ps5upload/tests/fio", "c2.bin", src);
    say("DONE");
    fclose(g_log);
    free(mem);
    return 0;
}
