/* Host-side tests for the TorBox key on the PS5 (torbox_key.c): the key is sealed on disk and
 * opens back exactly; a tampered or damaged saved key is refused, never returned as garbage; a
 * damaged key file is left alone (not replaced, which would lose the saved key). */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "torbox_key.h"

static int failures = 0;

#define CHECK(expr)                                                 \
    do {                                                            \
        if (!(expr)) {                                              \
            fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #expr); \
            failures++;                                             \
        }                                                           \
    } while (0)

static const char *dir = "/tmp/ps5upload-torbox-key-selftest";
static char sealed_path[512], keyfile_path[512];

static void fresh_dir(void) {
    char cmd[700];
    snprintf(cmd, sizeof cmd, "rm -rf %s && mkdir -p %s", dir, dir);
    if (system(cmd) != 0) abort();
    snprintf(sealed_path, sizeof sealed_path, "%s/key.json", dir);
    snprintf(keyfile_path, sizeof keyfile_path, "%s/key.bin", dir);
    torbox_key_set_paths(sealed_path, keyfile_path);
}

static char *read_all(const char *path, size_t *len) {
    FILE *f = fopen(path, "rb");
    char *buf;
    size_t n;
    if (!f) return NULL;
    fseek(f, 0, SEEK_END);
    n = (size_t)ftell(f);
    fseek(f, 0, SEEK_SET);
    buf = malloc(n + 1);
    if (buf) {
        if (fread(buf, 1, n, f) != n) n = 0;
        buf[n] = '\0';
    }
    fclose(f);
    if (len) *len = n;
    return buf;
}

static void write_all(const char *path, const char *text) {
    FILE *f = fopen(path, "wb");
    if (!f) abort();
    fputs(text, f);
    fclose(f);
}

static void round_trip(void) {
    char out[512];
    fresh_dir();
    CHECK(torbox_key_load(out, sizeof out) == 0); /* nothing saved yet */

    CHECK(torbox_key_save("TB-SECRET-KEY-123") == 0);
    CHECK(torbox_key_load(out, sizeof out) == (long)strlen("TB-SECRET-KEY-123"));
    CHECK(strcmp(out, "TB-SECRET-KEY-123") == 0);

    /* A second save replaces the first; the new key is what opens. */
    CHECK(torbox_key_save("second-key") == 0);
    CHECK(torbox_key_load(out, sizeof out) == 10);
    CHECK(strcmp(out, "second-key") == 0);
}

static void the_file_holds_no_clear_key(void) {
    size_t len = 0;
    char *text;
    fresh_dir();
    CHECK(torbox_key_save("TB-SECRET-KEY-123") == 0);
    text = read_all(sealed_path, &len);
    CHECK(text != NULL);
    if (text) {
        CHECK(strstr(text, "TB-SECRET-KEY-123") == NULL);
        CHECK(strstr(text, "\"sealed\":\"") != NULL);
        free(text);
    }
    /* The key file is private: 32 random bytes, hex encoded, mode 0600. */
    struct stat st;
    CHECK(stat(keyfile_path, &st) == 0);
    CHECK((st.st_mode & 0777) == 0600);
}

static void a_second_save_uses_a_new_nonce(void) {
    size_t a = 0, b = 0;
    char *first, *second;
    fresh_dir();
    CHECK(torbox_key_save("same-key") == 0);
    first = read_all(sealed_path, &a);
    CHECK(torbox_key_save("same-key") == 0);
    second = read_all(sealed_path, &b);
    CHECK(first && second);
    /* The same key sealed twice must not produce the same bytes (a fresh nonce each time). */
    if (first && second) CHECK(strcmp(first, second) != 0);
    free(first);
    free(second);
}

static void a_tampered_key_is_refused(void) {
    char out[512];
    size_t n = 0;
    char *text;
    fresh_dir();
    CHECK(torbox_key_save("TB-SECRET-KEY-123") == 0);
    text = read_all(sealed_path, &n);
    CHECK(text != NULL);
    if (!text) return;
    /* Flip one hex digit inside the sealed value (after the nonce and mac). */
    char *at = strstr(text, "\"sealed\":\"");
    CHECK(at != NULL);
    if (at) {
        char *digit = at + strlen("\"sealed\":\"") + 100;
        *digit = (*digit == '0') ? '1' : '0';
        write_all(sealed_path, text);
        CHECK(torbox_key_load(out, sizeof out) == -1);
        CHECK(out[0] == '\0');
    }
    free(text);
}

static void a_key_file_of_another_install_is_refused(void) {
    char out[512];
    fresh_dir();
    CHECK(torbox_key_save("TB-SECRET-KEY-123") == 0);
    /* Another key file (a different install, or a damaged one): the saved key does not open. */
    write_all(keyfile_path, "00000000000000000000000000000000000000000000000000000000000000ff");
    CHECK(torbox_key_load(out, sizeof out) == -1);
    CHECK(out[0] == '\0');
}

static void a_damaged_key_file_is_not_replaced(void) {
    char out[512];
    size_t n = 0;
    char *before, *after;
    fresh_dir();
    CHECK(torbox_key_save("TB-SECRET-KEY-123") == 0);
    write_all(keyfile_path, "damaged");
    before = read_all(keyfile_path, &n);
    /* Saving again must not quietly make a new key file: that would lose the saved key. */
    CHECK(torbox_key_save("another") == -1);
    after = read_all(keyfile_path, &n);
    CHECK(before && after && strcmp(before, after) == 0);
    CHECK(torbox_key_load(out, sizeof out) == -1);
    free(before);
    free(after);
}

static void forgetting_removes_the_key(void) {
    char out[512];
    fresh_dir();
    CHECK(torbox_key_save("TB-SECRET-KEY-123") == 0);
    CHECK(torbox_key_forget() == 0);
    CHECK(torbox_key_load(out, sizeof out) == 0);
    /* Forgetting twice is not an error. */
    CHECK(torbox_key_forget() == 0);
}

static void a_key_too_big_or_empty_is_refused(void) {
    char out[512];
    char huge[1000];
    fresh_dir();
    CHECK(torbox_key_save("") == -1);
    CHECK(torbox_key_save(NULL) == -1);
    memset(huge, 'k', sizeof huge - 1);
    huge[sizeof huge - 1] = '\0';
    CHECK(torbox_key_save(huge) == -1);
    CHECK(torbox_key_load(out, 0) == -1);
}

int main(void) {
    round_trip();
    the_file_holds_no_clear_key();
    a_second_save_uses_a_new_nonce();
    a_tampered_key_is_refused();
    a_key_file_of_another_install_is_refused();
    a_damaged_key_file_is_not_replaced();
    forgetting_removes_the_key();
    a_key_too_big_or_empty_is_refused();
    if (failures) {
        fprintf(stderr, "torbox key self-test: %d failure(s)\n", failures);
        return 1;
    }
    printf("torbox key self-test: all checks passed\n");
    return 0;
}
