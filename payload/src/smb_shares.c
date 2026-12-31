/* See include/smb_shares.h. */
#include "smb_shares.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "monocypher.h"
#include "smbd_json.h"
#include "smbd_path.h"

#define LINE_MAX_BYTES (8192u + 2u * (40u + SMB_KEY_MAX)) /* an SFTP line carries its encrypted key */
#define FILE_MAX_BYTES (SMB_SHARES_PER_FILE * LINE_MAX_BYTES)

static pthread_mutex_t g_mu = PTHREAD_MUTEX_INITIALIZER;
static const char *g_file = SMB_SHARES_PATH;
static const char *g_src_file = SMB_SOURCES_PATH;
static const char *g_key_file = SMB_SHARES_KEY_PATH;
static char g_src_buf[600];

void smb_shares_set_paths(const char *file, const char *key_file) {
    g_file = file ? file : SMB_SHARES_PATH;
    g_key_file = key_file ? key_file : SMB_SHARES_KEY_PATH;
    g_src_file = SMB_SOURCES_PATH;
    if (file) {
        const char *slash = strrchr(file, '/');
        int k = snprintf(g_src_buf, sizeof g_src_buf, "%.*ssources.jsonl", slash ? (int)(slash - file + 1) : 0, file);
        if (k > 0 && (size_t)k < sizeof g_src_buf) g_src_file = g_src_buf;
    }
}

int smb_share_is_smb(const smb_share_t *s) { return !s->proto[0] || !strcmp(s->proto, "smb"); }

unsigned smb_proto_port(const char *proto) {
    if (!proto[0] || !strcmp(proto, "smb")) return 445;
    if (!strcmp(proto, "ftp") || !strcmp(proto, "ftps")) return 21;
    if (!strcmp(proto, "webdav")) return 80;
    if (!strcmp(proto, "webdavs")) return 443;
    if (!strcmp(proto, "sftp")) return 22;
    return 0;
}

/* ---- pure ---- */

static void hex_of(const uint8_t *b, size_t n, char *out) {
    static const char d[] = "0123456789abcdef";
    size_t i;
    for (i = 0; i < n; i++) {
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
    size_t i;
    for (i = 0; i < n; i++) {
        int a = nib(s[2 * i]), b = nib(s[2 * i + 1]);
        if (a < 0 || b < 0) return -1;
        out[i] = (uint8_t)(a << 4 | b);
    }
    return 0;
}

/* `text` sealed under `key` as "<name>":"<hex nonce || mac || ciphertext>". 0 or -1. */
static int seal_field(sj_buf_t *b, const char *name, const char *text, const uint8_t key[32]) {
    size_t pl = strlen(text);
    uint8_t nonce[24], mac[16], *ct = malloc(pl ? pl : 1);
    char *hex = malloc(2 * (24 + 16 + pl) + 1);
    if (!ct || !hex) {
        free(ct);
        free(hex);
        return -1;
    }
    arc4random_buf(nonce, sizeof nonce);
    crypto_aead_lock(ct, mac, key, nonce, NULL, 0, (const uint8_t *)text, pl);
    hex_of(nonce, 24, hex);
    hex_of(mac, 16, hex + 48);
    hex_of(ct, pl, hex + 80);
    sj_kv_str(b, 1, name, hex);
    crypto_wipe(ct, pl);
    free(ct);
    free(hex);
    return 0;
}

/* The text of a sealed field into out (cap bytes, NUL-terminated): its length, or 0 when the field
 * is missing or does not open (a NUL inside is not text we wrote). */
static size_t open_field(const char *line, size_t n, const char *name, const uint8_t key[32], char *out, size_t cap) {
    size_t hcap = 2 * (24 + 16 + cap) + 2, hl, pl, got = 0;
    char *hex = malloc(hcap);
    uint8_t nonce[24], mac[16], *ct = malloc(cap);
    out[0] = '\0';
    if (hex && ct && sj_str(line, n, name, hex, hcap) == 1) {
        hl = strlen(hex);
        pl = hl >= 80 && hl % 2 == 0 ? (hl - 80) / 2 : 0;
        if (pl > 0 && pl < cap && unhex(hex, nonce, 24) == 0 && unhex(hex + 48, mac, 16) == 0 &&
            unhex(hex + 80, ct, pl) == 0 && crypto_aead_unlock((uint8_t *)out, mac, key, nonce, NULL, 0, ct, pl) == 0) {
            out[pl] = '\0';
            if (strlen(out) == pl) got = pl;
            else crypto_wipe(out, cap);
        }
    }
    if (ct) crypto_wipe(ct, cap);
    free(ct);
    free(hex);
    return got;
}

int smb_share_to_line(const smb_share_t *s, const uint8_t key[32], char *out, size_t cap) {
    sj_buf_t b;
    int len = -1;
    sj_init(&b, cap);
    sj_raw(&b, "{");
    sj_kv_str(&b, 0, "id", s->id);
    sj_kv_str(&b, 1, "name", s->name);
    sj_kv_str(&b, 1, "host", s->host);
    sj_fmt(&b, ",\"port\":%u", (unsigned)(s->port ? s->port : smb_proto_port(s->proto)));
    sj_kv_str(&b, 1, "share", s->share);
    sj_kv_str(&b, 1, "user", s->user);
    sj_kv_str(&b, 1, "domain", s->domain);
    sj_kv_str(&b, 1, "start_path", s->start_path);
    if (!smb_share_is_smb(s)) {
        sj_kv_str(&b, 1, "proto", s->proto);
        sj_kv_str(&b, 1, "base", s->base);
        sj_fmt(&b, ",\"from_root\":%s", s->from_root ? "true" : "false");
        sj_kv_str(&b, 1, "host_key", s->host_key);
        if (smbd_user_agent_emit(s->proto, s->user_agent)) sj_kv_str(&b, 1, "user_agent", s->user_agent);
    }
    if ((s->password[0] && seal_field(&b, "secret", s->password, key) != 0) ||
        (s->ssh_key[0] && !strcmp(s->proto, "sftp") && seal_field(&b, "key_secret", s->ssh_key, key) != 0)) {
        if (b.buf) crypto_wipe(b.buf, b.cap);
        sj_free(&b);
        return -1;
    }
    sj_raw(&b, "}");
    if (!b.err && b.buf && b.len < cap) {
        memcpy(out, b.buf, b.len + 1);
        len = (int)b.len;
    }
    sj_free(&b);
    return len;
}

int smb_share_from_line(const char *line, size_t n, const uint8_t key[32], smb_share_t *s) {
    uint64_t port = 445;
    memset(s, 0, sizeof *s);
    if (sj_str(line, n, "id", s->id, sizeof s->id) != 1 || strlen(s->id) != SMB_ID_LEN) return -1;
    if (sj_str(line, n, "host", s->host, sizeof s->host) != 1) return -1;
    if (sj_str(line, n, "proto", s->proto, sizeof s->proto) < 0) return -1;
    /* Old lines lack the field. Other protocols ignore it even when a hand-edited line carries it. */
    if (smbd_user_agent_proto(s->proto) &&
        smbd_user_agent_from_json(line, n, "user_agent", s->user_agent, sizeof s->user_agent) < 0)
        return -1;
    {
        int sr = sj_str(line, n, "share", s->share, sizeof s->share);
        if (sr < 0 || (smb_share_is_smb(s) && sr != 1)) return -1; /* a share is SMB's */
    }
    if (sj_str(line, n, "base", s->base, sizeof s->base) < 0) return -1;
    if (sj_bool(line, n, "from_root", &s->from_root) < 0) return -1;
    if (sj_str(line, n, "host_key", s->host_key, sizeof s->host_key) < 0) return -1;
    if (sj_str(line, n, "name", s->name, sizeof s->name) < 0) return -1;
    if (sj_str(line, n, "user", s->user, sizeof s->user) < 0) return -1;
    if (sj_str(line, n, "domain", s->domain, sizeof s->domain) < 0) return -1;
    if (sj_str(line, n, "start_path", s->start_path, sizeof s->start_path) < 0) return -1;
    if (sj_u64(line, n, "port", &port) < 0 || port == 0 || port > 65535) return -1;
    s->port = (uint16_t)port;
    s->has_password = open_field(line, n, "secret", key, s->password, sizeof s->password) > 0;
    if (!strcmp(s->proto, "sftp")) s->has_key = open_field(line, n, "key_secret", key, s->ssh_key, sizeof s->ssh_key) > 0;
    if (smb_share_check(s, NULL) != 0) {
        crypto_wipe(s->password, sizeof s->password);
        crypto_wipe(s->ssh_key, sizeof s->ssh_key);
        return -1;
    }
    return 0;
}

static int text_ok(const char *s, size_t max) {
    const unsigned char *p = (const unsigned char *)s;
    if (strlen(s) >= max) return 0;
    for (; *p; p++)
        if (*p < 0x20 || *p == 0x7f) return 0;
    return 1;
}

/* "" or a PEM-armoured private key: "-----BEGIN ", printable text and line breaks. */
static int key_text_ok(const char *k) {
    const unsigned char *p = (const unsigned char *)k;
    if (!k[0]) return 1;
    if (strncmp(k, "-----BEGIN ", 11) != 0 || strlen(k) >= SMB_KEY_MAX) return 0;
    for (; *p; p++)
        if ((*p < 0x20 && *p != '\n' && *p != '\r') || *p == 0x7f) return 0;
    return 1;
}

/* "" or "SHA256:" + 43 characters of unpadded base64 (a SHA-256). */
static int host_key_ok(const char *k) {
    size_t i;
    if (!k[0]) return 1;
    if (strncmp(k, "SHA256:", 7) != 0 || strlen(k) != 7 + 43) return 0;
    for (i = 7; k[i]; i++) {
        char c = k[i];
        if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '+' || c == '/')) return 0;
    }
    return 1;
}

int smb_share_check(smb_share_t *s, const char **why) {
    char norm[sizeof s->start_path], bnorm[sizeof s->base];
    char ua[sizeof s->user_agent];
    const char *w = NULL;
    int smb = smb_share_is_smb(s);
    ua[0] = '\0';
    if (!smb_proto_port(s->proto)) w = "bad_proto";
    else if (!smbp_host_ok(s->host)) w = "bad_host";
    else if (smb && !smbp_share_ok(s->share)) w = "bad_share";
    else if (!text_ok(s->name, SMB_NAME_MAX)) w = "bad_name";
    else if (!text_ok(s->user, SMB_FIELD_MAX) || (smb && (strchr(s->user, '\\') || strchr(s->user, '/')))) w = "bad_user";
    else if (smb && (!text_ok(s->domain, SMB_FIELD_MAX) || strchr(s->domain, '\\') || strchr(s->domain, '/'))) w = "bad_domain";
    else if (smbd_user_agent_for_proto(s->proto, s->user_agent, ua, sizeof ua) != 0)
        w = "bad_user_agent";
    else if (smbp_rel_normalize(s->start_path, norm, sizeof norm) != 0) w = "bad_path";
    else if (!smb && smbp_rel_normalize(s->base, bnorm, sizeof bnorm) != 0) w = "bad_base";
    else if (!host_key_ok(s->host_key)) w = "bad_host_key";
    else if (!strcmp(s->proto, "sftp") && !key_text_ok(s->ssh_key)) w = "bad_key";
    if (w) {
        if (why) *why = w;
        return -1;
    }
    memcpy(s->start_path, norm, sizeof norm);
    memcpy(s->user_agent, ua, sizeof ua); /* canonical trimmed value; always "" outside WebDAV */
    if (smb) {
        snprintf(s->proto, sizeof s->proto, "smb");
        s->base[0] = '\0';
        s->from_root = 0;
        s->host_key[0] = '\0';
        crypto_wipe(s->ssh_key, sizeof s->ssh_key);
        s->has_key = 0;
    } else {
        memcpy(s->base, bnorm, sizeof bnorm);
        s->share[0] = '\0';
        s->domain[0] = '\0';
        if (strcmp(s->proto, "sftp")) {
            crypto_wipe(s->ssh_key, sizeof s->ssh_key);
            s->has_key = 0;
        }
        if (strcmp(s->proto, "ftp") && strcmp(s->proto, "ftps") && strcmp(s->proto, "sftp")) s->from_root = 0;
        /* no TLS and no SSH, no key to pin */
        if (strcmp(s->proto, "ftps") && strcmp(s->proto, "webdavs") && strcmp(s->proto, "sftp")) s->host_key[0] = '\0';
    }
    if (!s->port) s->port = (uint16_t)smb_proto_port(s->proto);
    if (!s->name[0]) {
        if (smb) snprintf(s->name, sizeof s->name, "%.60s/%.60s", s->host, s->share);
        else snprintf(s->name, sizeof s->name, "%.100s", s->host);
    }
    return 0;
}

int smb_path_parse(const char *p, char id[SMB_ID_LEN + 1], char *rel, size_t cap) {
    const char *s, *slash;
    size_t i;
    if (!p || strncmp(p, SMB_PATH_PREFIX, sizeof SMB_PATH_PREFIX - 1) != 0) return -1;
    s = p + sizeof SMB_PATH_PREFIX - 1;
    slash = strchr(s, '/');
    if ((slash ? (size_t)(slash - s) : strlen(s)) != SMB_ID_LEN) return -1;
    for (i = 0; i < SMB_ID_LEN; i++)
        if (nib(s[i]) < 0 || (s[i] >= 'A' && s[i] <= 'F')) return -1;
    memcpy(id, s, SMB_ID_LEN);
    id[SMB_ID_LEN] = '\0';
    return smbp_rel_normalize(slash ? slash : "", rel, cap);
}

int smb_path_make(const char *id, const char *rel, char *out, size_t cap) {
    int k = snprintf(out, cap, "%s%s/%s", SMB_PATH_PREFIX, id, rel);
    if (k < 0 || (size_t)k >= cap) {
        if (cap) out[0] = '\0';
        return -1;
    }
    return 0;
}

/* ---- the file ---- */

static int ensure_dir(void) {
    char dir[512];
    const char *slash = strrchr(g_file, '/');
    size_t n = slash ? (size_t)(slash - g_file) : 0;
    if (!n || n >= sizeof dir) return 0;
    memcpy(dir, g_file, n);
    dir[n] = '\0';
    if (mkdir(dir, 0700) != 0 && errno != EEXIST) return -1;
    return 0;
}

static int write_whole(const char *path, const void *data, size_t len, mode_t mode) {
    char tmp[600];
    int fd, k;
    size_t done = 0;
    k = snprintf(tmp, sizeof tmp, "%s.tmp", path); /* same folder: the rename never crosses a mount */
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

/* The per-console key, made on first use. A new key is made ONLY when there is none (ENOENT) or
 * the file is read to its end and is not a key: a failure to open or read it (EMFILE, EACCES, an
 * I/O error) is an error, not a reason to replace the key, which would silently make every saved
 * share password undecryptable. */
static int load_key(uint8_t key[32]) {
    char hex[65];
    int fd;
    size_t got = 0;
    if (ensure_dir() != 0) return -1;
    fd = open(g_key_file, O_RDONLY);
    if (fd < 0) {
        if (errno != ENOENT) return -1;
    } else {
        for (;;) { /* the first 64 bytes (a trailing newline after them is tolerated, as before) */
            ssize_t n = read(fd, hex + got, 64 - got);
            if (n < 0 && errno == EINTR) continue;
            if (n < 0) {
                close(fd);
                return -1;
            }
            if (n == 0) break;
            got += (size_t)n;
            if (got >= 64) break;
        }
        close(fd);
        hex[got] = '\0';
        if (got == 64 && unhex(hex, key, 32) == 0) return 0;
        /* read to the end and not a key (empty, short, garbled): made again below */
    }
    arc4random_buf(key, 32);
    hex_of(key, 32, hex);
    if (write_whole(g_key_file, hex, 64, 0600) != 0) {
        crypto_wipe(key, 32);
        return -1;
    }
    return 0;
}

/* One file's servers (SMB ones from the shares file, the others from the sources file). */
static int load_file_locked(const char *file, int want_smb, smb_share_t *out, int max, const uint8_t key[32]) {
    char *buf;
    int fd, n = 0;
    ssize_t got;
    size_t len = 0;
    char *p;
    fd = open(file, O_RDONLY);
    if (fd < 0) return errno == ENOENT ? 0 : SMB_SHARES_E_IO;
    buf = malloc(FILE_MAX_BYTES + 1);
    if (!buf) {
        close(fd);
        return SMB_SHARES_E_IO;
    }
    /* To the end of the file, or not at all. A read that failed partway used to count as the end:
     * the shares read so far were taken for all of them, and the next save or remove wrote the
     * file back without the rest. */
    while (len < FILE_MAX_BYTES) {
        got = read(fd, buf + len, FILE_MAX_BYTES - len);
        if (got < 0 && errno == EINTR) continue;
        if (got < 0) {
            close(fd);
            crypto_wipe(buf, len);
            free(buf);
            return SMB_SHARES_E_IO;
        }
        if (got == 0) break;
        len += (size_t)got;
    }
    close(fd);
    buf[len] = '\0';
    p = buf;
    while (*p && n < max) {
        char *nl = strchr(p, '\n');
        size_t l = nl ? (size_t)(nl - p) : strlen(p);
        /* a bad line, or one of the other file's kind, is dropped */
        if (l && smb_share_from_line(p, l, key, &out[n]) == 0 && smb_share_is_smb(&out[n]) == want_smb) n++;
        if (!nl) break;
        p = nl + 1;
    }
    crypto_wipe(buf, len);
    free(buf);
    return n;
}

/* Every saved server: SMB shares first, then the others. */
static int load_locked(smb_share_t *out, int max, const uint8_t key[32]) {
    int a = load_file_locked(g_file, 1, out, max < SMB_SHARES_PER_FILE ? max : SMB_SHARES_PER_FILE, key), b;
    if (a < 0) return a;
    b = load_file_locked(g_src_file, 0, out + a, max - a < SMB_SHARES_PER_FILE ? max - a : SMB_SHARES_PER_FILE, key);
    if (b < 0) return b;
    return a + b;
}

/* One file: the servers of its kind among v[0..n). */
static int save_file_locked(const char *file, int want_smb, const smb_share_t *v, int n, const uint8_t key[32]) {
    char *buf = malloc(FILE_MAX_BYTES), *line = malloc(LINE_MAX_BYTES);
    size_t len = 0;
    int i, rc = 0;
    if (!buf || !line) {
        free(buf);
        free(line);
        return SMB_SHARES_E_IO;
    }
    for (i = 0; i < n && rc == 0; i++) {
        int k;
        if (smb_share_is_smb(&v[i]) != want_smb) continue;
        k = smb_share_to_line(&v[i], key, line, LINE_MAX_BYTES);
        if (k < 0 || len + (size_t)k + 1 > FILE_MAX_BYTES) {
            rc = SMB_SHARES_E_FULL;
            break;
        }
        memcpy(buf + len, line, (size_t)k);
        len += (size_t)k;
        buf[len++] = '\n';
    }
    /* no other-protocol servers and no file yet: none is made (nothing changes for SMB-only users) */
    if (rc == 0 && !want_smb && len == 0 && access(file, F_OK) != 0) {
        free(buf);
        free(line);
        return 0;
    }
    if (rc == 0 && (ensure_dir() != 0 || write_whole(file, buf, len, 0600) != 0)) rc = SMB_SHARES_E_IO;
    free(buf);
    free(line);
    return rc;
}

static int save_locked(const smb_share_t *v, int n, const uint8_t key[32]) {
    int rc = save_file_locked(g_file, 1, v, n, key);
    if (rc == 0) rc = save_file_locked(g_src_file, 0, v, n, key);
    return rc;
}

int smb_shares_load(smb_share_t *out, int max) {
    uint8_t key[32];
    int n;
    pthread_mutex_lock(&g_mu);
    if (load_key(key) != 0) {
        pthread_mutex_unlock(&g_mu);
        return SMB_SHARES_E_IO;
    }
    n = load_locked(out, max, key);
    crypto_wipe(key, sizeof key);
    pthread_mutex_unlock(&g_mu);
    return n;
}

int smb_shares_get(const char *id, smb_share_t *out) {
    smb_share_t *v = calloc(SMB_SHARES_MAX, sizeof *v);
    int n, i, rc = SMB_SHARES_E_NOT_FOUND;
    if (!v) return SMB_SHARES_E_IO;
    n = smb_shares_load(v, SMB_SHARES_MAX);
    if (n < 0) rc = n;
    for (i = 0; i < n; i++) {
        if (strcmp(v[i].id, id) == 0) {
            *out = v[i];
            rc = 0;
            break;
        }
    }
    crypto_wipe(v, SMB_SHARES_MAX * sizeof *v);
    free(v);
    return rc;
}

static int change(smb_share_t *put, const char *remove_id) {
    smb_share_t *v = calloc(SMB_SHARES_MAX + 1, sizeof *v);
    uint8_t key[32];
    int n, i, rc = 0, at = -1;
    if (!v) return SMB_SHARES_E_IO;
    pthread_mutex_lock(&g_mu);
    if (load_key(key) != 0) {
        rc = SMB_SHARES_E_IO;
        goto out;
    }
    n = load_locked(v, SMB_SHARES_MAX, key);
    if (n < 0) {
        rc = n;
        goto out;
    }
    if (remove_id) {
        for (i = 0; i < n; i++)
            if (strcmp(v[i].id, remove_id) == 0) at = i;
        if (at < 0) {
            rc = SMB_SHARES_E_NOT_FOUND;
            goto out;
        }
        memmove(&v[at], &v[at + 1], (size_t)(n - at - 1) * sizeof *v);
        n--;
    } else {
        if (!put->id[0]) {
            uint8_t r[4];
            int clash;
            do {
                arc4random_buf(r, sizeof r);
                hex_of(r, 4, put->id);
                clash = 0;
                for (i = 0; i < n; i++)
                    if (strcmp(v[i].id, put->id) == 0) clash = 1;
            } while (clash);
        }
        for (i = 0; i < n; i++)
            if (strcmp(v[i].id, put->id) == 0) at = i;
        {
            /* each file holds SMB_SHARES_PER_FILE (an edit that changes the protocol moves the server) */
            int same = 0;
            for (i = 0; i < n; i++)
                if (i != at && smb_share_is_smb(&v[i]) == smb_share_is_smb(put)) same++;
            if (same >= SMB_SHARES_PER_FILE) {
                rc = SMB_SHARES_E_FULL;
                goto out;
            }
        }
        if (at < 0) at = n++;
        v[at] = *put;
    }
    rc = save_locked(v, n, key);
out:
    crypto_wipe(key, sizeof key);
    pthread_mutex_unlock(&g_mu);
    crypto_wipe(v, (SMB_SHARES_MAX + 1) * sizeof *v);
    free(v);
    return rc;
}

int smb_shares_put(smb_share_t *s) {
    if (smb_share_check(s, NULL) != 0) return SMB_SHARES_E_BAD;
    return change(s, NULL);
}

int smb_shares_remove(const char *id) { return change(NULL, id); }

/* ---- an FTP or WebDAV server as typed ---- */

static int lower_c(int c) { return c >= 'A' && c <= 'Z' ? c - 'A' + 'a' : c; }

static int scheme_is(const char *t, size_t n, const char *name) {
    size_t i;
    if (n != strlen(name)) return 0;
    for (i = 0; i < n; i++)
        if (lower_c((unsigned char)t[i]) != name[i]) return 0;
    return 1;
}

/* The protocol a URL scheme names ("" for none it knows). */
static const char *scheme_proto(const char *t, size_t n) {
    if (scheme_is(t, n, "ftp")) return "ftp";
    if (scheme_is(t, n, "ftps")) return "ftps";
    if (scheme_is(t, n, "http") || scheme_is(t, n, "dav") || scheme_is(t, n, "webdav")) return "webdav";
    if (scheme_is(t, n, "https") || scheme_is(t, n, "davs") || scheme_is(t, n, "webdavs")) return "webdavs";
    if (scheme_is(t, n, "smb") || scheme_is(t, n, "cifs")) return "smb";
    if (scheme_is(t, n, "sftp") || scheme_is(t, n, "ssh")) return "sftp";
    return "";
}

int smb_parse_source_server(const char *in, const char *proto, char *host, size_t host_cap, uint16_t *port,
                            char *path, size_t path_cap) {
    char buf[2048];
    const char *p, *auth_end, *h, *he, *colon_slash;
    size_t len, o = 0;
    unsigned long pv = 0;
    if (!in || !host_cap || !path_cap) return -1;
    host[0] = path[0] = '\0';
    *port = 0;
    while (*in == ' ' || *in == '\t') in++;
    len = strlen(in);
    while (len && (in[len - 1] == ' ' || in[len - 1] == '\t')) len--;
    if (len == 0 || len >= sizeof buf) return -1;
    memcpy(buf, in, len);
    buf[len] = '\0';
    p = buf;
    colon_slash = strstr(p, "://");
    if (colon_slash) {
        const char *named = scheme_proto(p, (size_t)(colon_slash - p));
        if (!named[0] || strcmp(named, proto) != 0) return -1; /* another protocol's address */
        p = colon_slash + 3;
    }
    auth_end = strchr(p, '/');
    if (!auth_end) auth_end = p + strlen(p);
    if (memchr(p, '@', (size_t)(auth_end - p))) return -1; /* credentials have their own fields */
    h = p;
    if (*h == '[') {
        const char *rb = memchr(h, ']', (size_t)(auth_end - h));
        size_t hl;
        if (!rb) return -1;
        hl = (size_t)(rb - h - 1);
        if (hl == 0 || hl >= host_cap) return -1;
        memcpy(host, h + 1, hl);
        host[hl] = '\0';
        he = rb + 1;
        if (he < auth_end && *he != ':') return -1;
    } else {
        const char *colon = memchr(h, ':', (size_t)(auth_end - h));
        size_t hl;
        if (colon && memchr(colon + 1, ':', (size_t)(auth_end - colon - 1))) colon = NULL; /* a bare IPv6 */
        he = colon ? colon : auth_end;
        hl = (size_t)(he - h);
        if (hl == 0 || hl >= host_cap) return -1;
        memcpy(host, h, hl);
        host[hl] = '\0';
    }
    if (he < auth_end && *he == ':') {
        const char *d = he + 1;
        if (d == auth_end) return -1;
        for (; d < auth_end; d++) {
            if (*d < '0' || *d > '9') return -1;
            pv = pv * 10 + (unsigned long)(*d - '0');
            if (pv > 65535) return -1;
        }
        if (pv == 0) return -1;
    }
    if (!smbp_host_ok(host)) {
        host[0] = '\0';
        return -1;
    }
    *port = (uint16_t)pv;
    /* the path, percent-decoded (a pasted URL has %20 for a space) */
    for (p = auth_end; *p; p++) {
        char c = *p;
        if (c == '%' && nib(p[1]) >= 0 && nib(p[2]) >= 0) {
            c = (char)(nib(p[1]) << 4 | nib(p[2]));
            p += 2;
        } else if (c == '?' || c == '#') {
            break;
        }
        if (o + 1 >= sizeof buf) return -1;
        if (!c) return -1;
        buf[o++] = c; /* buf's own bytes before p were already read */
    }
    buf[o] = '\0';
    return smbp_rel_normalize(buf, path, path_cap) == 0 ? 0 : -1;
}
