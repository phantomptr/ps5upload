/* The TorBox key on the PS5: see include/torbox_key.h. The sealing follows smb_shares.c
 * (XChaCha20-Poly1305 via monocypher, a random 24-byte nonce per save, hex fields); a damaged key
 * file is refused instead of being replaced, as remote/store.rs does for the engine's passwords. */
#include "torbox_key.h"

#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "monocypher.h"

enum { KEY_MAX = 512, NONCE = 24, MAC = 16, KEY_LEN = 32 };

static const char *g_file = TORBOX_KEY_PATH;
static const char *g_key_file = TORBOX_KEYFILE_PATH;

void torbox_key_set_paths(const char *file, const char *key_file) {
    g_file = file ? file : TORBOX_KEY_PATH;
    g_key_file = key_file ? key_file : TORBOX_KEYFILE_PATH;
}

static void hex_of(const uint8_t *b, size_t n, char *out) {
    static const char d[] = "0123456789abcdef";
    for (size_t i = 0; i < n; i++) {
        out[2 * i] = d[b[i] >> 4];
        out[2 * i + 1] = d[b[i] & 15];
    }
    out[2 * n] = '\0';
}

static int nib(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

static int unhex(const char *s, uint8_t *out, size_t n) {
    for (size_t i = 0; i < n; i++) {
        int a = nib(s[2 * i]), b = nib(s[2 * i + 1]);
        if (a < 0 || b < 0) return -1;
        out[i] = (uint8_t)(a << 4 | b);
    }
    return 0;
}

/* Writes data to path whole or not at all: a temporary file beside it, synced, then renamed. */
static int write_whole(const char *path, const void *data, size_t len, mode_t mode) {
    char tmp[600];
    size_t done = 0;
    int fd, k;
    k = snprintf(tmp, sizeof tmp, "%s.tmp", path);
    if (k < 0 || (size_t)k >= sizeof tmp) return -1;
    fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, mode);
    if (fd < 0) return -1;
    (void)fchmod(fd, mode);
    while (done < len) {
        ssize_t w = write(fd, (const char *)data + done, len - done);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) break;
        done += (size_t)w;
    }
    if (done != len || fsync(fd) != 0) {
        close(fd);
        unlink(tmp);
        return -1;
    }
    close(fd);
    if (rename(tmp, path) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

/* The 32-byte key file: read it, or make one only when there is none. A file that is there but
 * is not a key is an error (never replaced). */
static int load_or_make_key(uint8_t key[KEY_LEN], int make) {
    char hex[2 * KEY_LEN + 2];
    size_t got = 0;
    int fd = open(g_key_file, O_RDONLY);
    if (fd < 0) {
        if (errno != ENOENT || !make) return -1;
        arc4random_buf(key, KEY_LEN);
        hex_of(key, KEY_LEN, hex);
        if (write_whole(g_key_file, hex, 2 * KEY_LEN, 0600) != 0) {
            crypto_wipe(key, KEY_LEN);
            return -1;
        }
        return 0;
    }
    for (;;) {
        ssize_t n = read(fd, hex + got, 2 * KEY_LEN - got);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) break;
        got += (size_t)n;
        if (got >= 2 * KEY_LEN) break;
    }
    close(fd);
    if (got == 2 * KEY_LEN && unhex(hex, key, KEY_LEN) == 0) return 0;
    crypto_wipe(hex, sizeof hex);
    return -1;
}

int torbox_key_save(const char *key) {
    uint8_t k[KEY_LEN], nonce[NONCE], mac[MAC];
    size_t pl;
    uint8_t *ct;
    char *text, *hex, *json;
    size_t hcap, jcap;
    int rc = -1;

    if (!key || !key[0]) return -1;
    pl = strlen(key);
    if (pl > KEY_MAX) return -1;
    if (load_or_make_key(k, 1) != 0) return -1;

    ct = malloc(pl);
    hcap = 2 * (NONCE + MAC + pl) + 1;
    hex = malloc(hcap);
    jcap = hcap + 64;
    json = malloc(jcap);
    text = malloc(pl + 1);
    if (!ct || !hex || !json || !text) goto done;

    arc4random_buf(nonce, sizeof nonce);
    crypto_aead_lock(ct, mac, k, nonce, NULL, 0, (const uint8_t *)key, pl);
    hex_of(nonce, NONCE, hex);
    hex_of(mac, MAC, hex + 2 * NONCE);
    hex_of(ct, pl, hex + 2 * (NONCE + MAC));
    if (snprintf(json, jcap, "{\"v\":1,\"sealed\":\"%s\"}\n", hex) < 0) goto done;
    if (write_whole(g_file, json, strlen(json), 0600) == 0) rc = 0;

done:
    crypto_wipe(k, sizeof k);
    if (ct) crypto_wipe(ct, pl);
    if (text) crypto_wipe(text, pl + 1);
    free(ct);
    free(hex);
    free(json);
    free(text);
    return rc;
}

long torbox_key_load(char *out, size_t cap) {
    uint8_t k[KEY_LEN], nonce[NONCE], mac[MAC], *ct = NULL;
    char *file = NULL, *hex = NULL;
    long result = -1;
    size_t n = 0, hl = 0, pl = 0;
    FILE *f;

    if (!out || cap == 0) return -1;
    out[0] = '\0';
    f = fopen(g_file, "rb");
    if (!f) return errno == ENOENT ? 0 : -1;
    file = malloc(2 * (NONCE + MAC + KEY_MAX) + 64);
    if (file) n = fread(file, 1, 2 * (NONCE + MAC + KEY_MAX) + 63, f);
    fclose(f);
    if (!file || n == 0) goto done;
    file[n] = '\0';

    /* The sealed value is the one quoted field after "sealed": hex of nonce, mac and ciphertext. */
    {
        const char *at = strstr(file, "\"sealed\":\"");
        const char *end;
        if (!at) goto done;
        at += strlen("\"sealed\":\"");
        end = strchr(at, '"');
        if (!end) goto done;
        hl = (size_t)(end - at);
        if (hl < 2 * (NONCE + MAC) || hl % 2 != 0) goto done;
        hex = malloc(hl + 1);
        if (!hex) goto done;
        memcpy(hex, at, hl);
        hex[hl] = '\0';
        pl = (hl - 2 * (NONCE + MAC)) / 2;
        if (pl == 0 || pl >= cap || pl > KEY_MAX) goto done;
        ct = malloc(pl);
        if (!ct) goto done;
        if (unhex(hex, nonce, NONCE) != 0 || unhex(hex + 2 * NONCE, mac, MAC) != 0 ||
            unhex(hex + 2 * (NONCE + MAC), ct, pl) != 0)
            goto done;
    }
    if (load_or_make_key(k, 0) != 0) goto done;
    if (crypto_aead_unlock((uint8_t *)out, mac, k, nonce, NULL, 0, ct, pl) != 0) {
        crypto_wipe(out, cap);
        goto done;
    }
    out[pl] = '\0';
    result = (long)pl;

done:
    crypto_wipe(k, sizeof k);
    if (file) crypto_wipe(file, 2 * (NONCE + MAC + KEY_MAX) + 64);
    if (hex) crypto_wipe(hex, hl + 1);
    if (ct) crypto_wipe(ct, pl);
    free(file);
    free(hex);
    free(ct);
    if (result < 0) out[0] = '\0';
    return result;
}

int torbox_key_forget(void) {
    if (unlink(g_file) != 0 && errno != ENOENT) return -1;
    return 0;
}
