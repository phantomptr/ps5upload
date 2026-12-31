/* The console web UI's settings file: see include/webui_settings.h. */
#include "webui_settings.h"
#include "atomic_file.h"

#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#include "webui_codec.h"
#include "webui_tile.h"

#define SETTINGS_MAX 4096 /* the file is ~45 bytes; anything this large is not ours */

void webui_settings_defaults(webui_settings_t *out) {
    out->lan = 0;
    out->tile = 1;
    out->enabled = 1;
    out->start_cheats = 0;
    out->tz_set = 0;
    out->tz_min = 0;
    out->smb_read_ahead = 1;
    out->hide_rp_connection_status = 0;
    out->webdav_conns = WEBUI_SETTINGS_WEBDAV_CONNS_DEFAULT;
    out->install_wait_s = WEBUI_SETTINGS_INSTALL_WAIT_S_DEFAULT;
}

int webui_settings_tile_wanted(const webui_settings_t *s) { return s->enabled && s->tile; }

webui_startup_t webui_startup_plan(const webui_settings_t *s) {
    webui_startup_t p;
    p.serve = s->enabled ? 1 : 0;
    p.tile_add = webui_settings_tile_wanted(s);
    p.tile_sweep = !p.tile_add;
    return p;
}

static int is_ws(char c) { return c == ' ' || c == '\t' || c == '\r' || c == '\n'; }

int webui_settings_load(const char *path, webui_settings_t *out) {
    char buf[SETTINGS_MAX + 1];
    size_t n = 0, a, b;
    webui_settings_t s;
    int fd, v, rc;

    webui_settings_defaults(out);
    fd = open(path, O_RDONLY);
    if (fd < 0) return 1;
    for (;;) {
        ssize_t r = read(fd, buf + n, sizeof buf - 1 - n);
        if (r < 0 && errno == EINTR) continue;
        if (r <= 0) break;
        n += (size_t)r;
        if (n == sizeof buf - 1) break;
    }
    close(fd);
    if (n >= SETTINGS_MAX) return 1;
    buf[n] = '\0';
    /* One JSON object: the first and last non-blank bytes are its braces (a cut-short file is
     * garbled, even when the keys it still has would read). */
    for (a = 0; a < n && is_ws(buf[a]); a++) {}
    for (b = n; b > a && is_ws(buf[b - 1]); b--) {}
    if (b - a < 2 || buf[a] != '{' || buf[b - 1] != '}') return 1;

    webui_settings_defaults(&s);
    rc = webui_json_bool(buf + a, b - a, "lan", &v);
    if (rc < 0) return 1;
    if (rc == 1) s.lan = v;
    rc = webui_json_bool(buf + a, b - a, "tile", &v);
    if (rc < 0) return 1;
    if (rc == 1) s.tile = v;
    rc = webui_json_bool(buf + a, b - a, "enabled", &v);
    if (rc < 0) return 1;
    if (rc == 1) s.enabled = v;
    rc = webui_json_bool(buf + a, b - a, "start_cheats", &v);
    if (rc < 0) return 1;
    if (rc == 1) s.start_cheats = v;
    rc = webui_json_bool(buf + a, b - a, "smb_read_ahead", &v);
    if (rc < 0) return 1;
    if (rc == 1) s.smb_read_ahead = v;
    rc = webui_json_bool(buf + a, b - a, "hide_rp_connection_status", &v);
    if (rc < 0) return 1;
    if (rc == 1) s.hide_rp_connection_status = v;
    {
        long long tz = 0;
        /* a bad value is Automatic, never a garbled file (see the header) */
        if (webui_json_i64(buf + a, b - a, "tz_min", &tz) == 1 && webui_tz_setting_ok((long)tz)) {
            s.tz_set = 1;
            s.tz_min = (int)tz;
        }
    }
    {
        long long conns = 0;
        /* A bad value is the default, never a garbled file: it must not reset other settings. */
        if (webui_json_i64(buf + a, b - a, "webdav_conns", &conns) == 1 &&
            webui_settings_webdav_conns_ok(conns))
            s.webdav_conns = (int)conns;
    }
    {
        long long wait_s = 0;
        /* A bad value is the default, never a garbled file: it must not reset other settings. */
        if (webui_json_i64(buf + a, b - a, "install_wait_s", &wait_s) == 1 &&
            webui_settings_install_wait_ok(wait_s))
            s.install_wait_s = (int)wait_s;
    }
    *out = s;
    return 0;
}

int webui_settings_save(const char *path, const webui_settings_t *s) {
    char tmp[1024], text[256];
    size_t len, done = 0;
    int fd, k;

    k = snprintf(tmp, sizeof tmp, "%s.tmp", path); /* same directory as `path`: the rename never crosses a mount */
    if (k < 0 || (size_t)k >= sizeof tmp) return -1;
    /* smb_read_ahead is written only when off (on by default since #1017's window): the file of
     * anyone who never turned it off stays as it was */
    k = snprintf(text, sizeof text, "{\"lan\":%s,\"tile\":%s,\"enabled\":%s,\"start_cheats\":%s%s",
                 s->lan ? "true" : "false", s->tile ? "true" : "false", s->enabled ? "true" : "false",
                 s->start_cheats ? "true" : "false", s->smb_read_ahead ? "" : ",\"smb_read_ahead\":false");
    if (k < 0 || (size_t)k >= sizeof text) return -1;
    len = (size_t)k;
    /* Omit the default-off experimental preference unless explicitly enabled. */
    if (s->hide_rp_connection_status) {
        k = snprintf(text + len, sizeof text - len, ",\"hide_rp_connection_status\":true");
        if (k < 0 || (size_t)k >= sizeof text - len) return -1;
        len += (size_t)k;
    }
    /* Only a supported non-default value is written; older helpers ignore the extra integer key. */
    if (s->webdav_conns != WEBUI_SETTINGS_WEBDAV_CONNS_DEFAULT &&
        webui_settings_webdav_conns_ok(s->webdav_conns)) {
        k = snprintf(text + len, sizeof text - len, ",\"webdav_conns\":%d", s->webdav_conns);
        if (k < 0 || (size_t)k >= sizeof text - len) return -1;
        len += (size_t)k;
    }
    /* Only a supported non-default value is written; older helpers ignore the extra integer key. */
    if (s->install_wait_s != WEBUI_SETTINGS_INSTALL_WAIT_S_DEFAULT &&
        webui_settings_install_wait_ok(s->install_wait_s)) {
        k = snprintf(text + len, sizeof text - len, ",\"install_wait_s\":%d", s->install_wait_s);
        if (k < 0 || (size_t)k >= sizeof text - len) return -1;
        len += (size_t)k;
    }
    if (s->tz_set && webui_tz_setting_ok(s->tz_min)) k = snprintf(text + len, sizeof text - len, ",\"tz_min\":%d}", s->tz_min);
    else k = snprintf(text + len, sizeof text - len, "}");
    if (k < 0 || (size_t)k >= sizeof text - len) return -1;
    len += (size_t)k;
    fd = state_file_open_fd(tmp, O_WRONLY | O_TRUNC, STATE_FILE_MODE);
    if (fd < 0) return -1;
    while (done < len) {
        ssize_t w = write(fd, text + done, len - done);
        if (w < 0 && errno == EINTR) continue;
        if (w <= 0) break;
        done += (size_t)w;
    }
    if (done != len || fsync(fd) != 0) {
        close(fd);
        unlink(tmp);
        return -1;
    }
    if (close(fd) != 0 || rename(tmp, path) != 0) {
        unlink(tmp);
        return -1;
    }
    return 0;
}

int webui_minion_forget(const char *const *paths, size_t n, int *removed) {
    struct stat st;
    size_t i;
    int rc = 0, gone = 0;
    for (i = 0; i < n; i++) {
        if (lstat(paths[i], &st) != 0) continue; /* never there (or already gone) */
        if (webui_tile_remove_files(paths[i]) != 0) rc = -1;
        else gone++;
    }
    if (removed) *removed = gone;
    return rc;
}
