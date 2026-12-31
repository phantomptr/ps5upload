/* Host self-test for the log kept in memory around a rest (rest_log.h, #1454), on a real file and with
 * fd 1 and 2 really pointing at it: nothing reaches the file while held, whoever prints and however
 * much; everything is there afterwards, in order; what did not fit is counted; a rotated file is
 * followed; a fatal signal handler brings the held text out. Results go to a copy of the first stdout. */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#include "rest_log.h"

static int g_out, failures;
static char g_path[300], g_old[310];
static char g_file[4 * 1024 * 1024];

#define CHECK(ok, label)                                          \
    do {                                                          \
        int ok_ = (ok);                                           \
        dprintf(g_out, "  %s %s\n", ok_ ? "PASS" : "FAIL", label); \
        if (!ok_) failures++;                                     \
    } while (0)

static size_t slurp(const char *path) {
    int fd = open(path, O_RDONLY);
    size_t n = 0;
    ssize_t r;
    while (fd >= 0 && n < sizeof g_file - 1 && (r = read(fd, g_file + n, sizeof g_file - 1 - n)) > 0) n += (size_t)r;
    if (fd >= 0) close(fd);
    g_file[n] = '\0';
    return n;
}

static void to_file(void) {
    int fd = open(g_path, O_WRONLY | O_CREAT | O_APPEND, 0644);
    dup2(fd, STDOUT_FILENO);
    dup2(fd, STDERR_FILENO);
    close(fd);
}

static void test_buffer(void) {
    char mem[16];
    rest_buf_t b = {mem, sizeof mem, 0, 0, 0};
    rest_buf_add(&b, "one\n", 4);
    rest_buf_add(&b, "two\nthree\nfour\n", 15);
    CHECK(b.len == 14 && !memcmp(mem, "one\ntwo\nthree\n", 14) && b.lost == 1, "cut at the end of a line");
    rest_buf_add(&b, "5\n", 2);
    CHECK(b.len == 14 && b.lost == 2, "once full nothing more is taken: no hole in the middle");
    b.len = 0, b.lost = 0, b.full = 0;
    rest_buf_add(&b, "a line longer than all of it\n", 29);
    CHECK(b.len == 0 && b.lost == 1, "a line that cannot fit is counted");
}

#define WRITERS 4
#define LINES 300
static void *writer(void *arg) {
    int id = (int)(long)arg;
    for (int i = 0; i < LINES; i++) {
        fprintf(i % 2 ? stderr : stdout, "w%d %04d\n", id, i);
        if (i % 20 == 0) rest_log_drain();
    }
    return NULL;
}

/* Every writer's lines are all there, each once and in its own order. */
static int all_in_order(void) {
    int next[WRITERS] = {0}, id, i;
    for (char *p = g_file; (p = strchr(p, 'w')) != NULL; p++) {
        if (sscanf(p, "w%d %d", &id, &i) != 2 || id < 0 || id >= WRITERS) continue;
        if (i != next[id]++) return 0;
    }
    for (id = 0; id < WRITERS; id++)
        if (next[id] != LINES) return 0;
    return 1;
}

static void run_writers(int release_meanwhile) {
    pthread_t t[WRITERS];
    unsigned lost;
    int burst;
    for (long i = 0; i < WRITERS; i++) pthread_create(&t[i], NULL, writer, (void *)i);
    for (int i = 0; release_meanwhile && i < 50; i++) {
        rest_log_hold();
        usleep(200);
        (void)rest_log_release(&lost, &burst);
    }
    for (int i = 0; i < WRITERS; i++) pthread_join(t[i], NULL);
}

int main(void) {
    char dir[] = "/tmp/rest-log-XXXXXX";
    struct stat st;
    unsigned lost = 9;
    int burst = 9, status = 0;
    g_out = dup(STDOUT_FILENO);
    dprintf(g_out, "rest_log_selftest\n");
    if (!mkdtemp(dir)) return 2;
    snprintf(g_path, sizeof g_path, "%s/stderr.log", dir);
    snprintf(g_old, sizeof g_old, "%s.old", g_path);
    setvbuf(stdout, NULL, _IONBF, 0);
    setvbuf(stderr, NULL, _IONBF, 0);
    test_buffer();

    to_file();
    rest_log_hold();
    fprintf(stderr, "before init\n");
    CHECK(slurp(g_path) == 12 && !rest_log_add("x\n", 2), "not set up: nothing is ever held");
    CHECK(rest_log_init() == 0, "set up");
    printf("normal\n");
    CHECK(slurp(g_path) == 19, "not held: straight to the file");

    rest_log_hold();
    printf("p1\n");
    fprintf(stderr, "p2\n");
    CHECK(rest_log_add("p3\n", 3) == 1, "a line of the caller's own is kept");
    (void)!write(STDERR_FILENO, "p4\n", 3);
    rest_log_drain();
    rest_log_hold(); /* again: changes nothing */
    CHECK(slurp(g_path) == 19, "held: the file gets nothing");
    CHECK(fstat(rest_log_fd(), &st) == 0 && st.st_size == 19, "the file's size is still known");
    CHECK(rest_log_release(&lost, &burst) == 12 && lost == 0 && burst == 0, "let go: all of it written, none lost");
    fprintf(stderr, "after\n");
    slurp(g_path);
    CHECK(!strcmp(g_file, "before init\nnormal\np1\np2\np3\np4\nafter\n"), "in order, and new lines go to the file again");
    CHECK(rest_log_release(&lost, &burst) == 0, "not held: nothing to let go");

    rest_log_hold();
    run_writers(0);
    CHECK(!strchr((slurp(g_path), g_file), 'w'), "four threads print: the file gets nothing");
    (void)rest_log_release(&lost, &burst);
    slurp(g_path);
    CHECK(lost == 0 && !burst && all_in_order(), "all their lines afterwards, each in order");

    (void)!ftruncate(rest_log_fd(), 0);
    rest_log_hold();
    for (int i = 0; i < 40000; i++) fprintf(stderr, "flood %06d ............................\n", i);
    fprintf(stderr, "never waits\n"); /* reaching this is the test: a full pipe must not block */
    CHECK(slurp(g_path) == 0, "far more than the pipe takes, and nobody drains: no writer waits");
    (void)rest_log_release(&lost, &burst);
    CHECK(burst == 1 && slurp(g_path) > 0 && !strncmp(g_file, "flood 000000", 12), "the start is kept, and the loss is said");

    (void)!ftruncate(rest_log_fd(), 0);
    rest_log_hold();
    for (int i = 0; i < 10000; i++) {
        fprintf(stderr, "steady %05d ............\n", i);
        if (i % 50 == 0) rest_log_drain();
    }
    (void)rest_log_release(&lost, &burst);
    {
        size_t n = slurp(g_path);
        unsigned kept = rest_buf_lines(g_file, n);
        CHECK(!burst && lost > 0 && kept + lost == 10000 && n <= REST_LOG_CAP && g_file[n - 1] == '\n',
              "past the buffer: whole lines, and every lost one is counted");
    }

    (void)rename(g_path, g_old);
    to_file();
    CHECK(rest_log_init() == 0, "after a rotation");
    rest_log_hold();
    fprintf(stderr, "to the new file\n");
    (void)rest_log_release(&lost, &burst);
    slurp(g_path);
    CHECK(!strcmp(g_file, "to the new file\n"), "the new file is the one written");

    (void)!ftruncate(rest_log_fd(), 0);
    run_writers(1);
    slurp(g_path);
    CHECK(rest_buf_lines(g_file, strlen(g_file)) == WRITERS * LINES, "held and let go under four writers: no line lost or doubled");

    (void)!ftruncate(rest_log_fd(), 0);
    {
        pid_t pid = fork();
        if (pid == 0) {
            rest_log_hold();
            fprintf(stderr, "drained\n");
            rest_log_drain();
            fprintf(stderr, "in the pipe\n");
            rest_log_crash();
            (void)!write(STDERR_FILENO, "[fatal]\n", 8);
            rest_log_crash();
            _exit(0);
        }
        waitpid(pid, &status, 0);
    }
    slurp(g_path);
    CHECK(status == 0 && !strcmp(g_file, "drained\nin the pipe\n[fatal]\n"), "a crash while held leaves everything in the file");

    unlink(g_path);
    unlink(g_old);
    rmdir(dir);
    dprintf(g_out, "rest_log_selftest: %s\n", failures ? "FAILED" : "ok");
    return failures ? 1 : 0;
}
