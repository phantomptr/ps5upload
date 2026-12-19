/* The TorBox "Download to PS5" request: see include/torbox_download.h. Pure string code. */
#include "torbox_download.h"

#include <stdio.h>
#include <string.h>

#include "webui_codec.h"

/* The desktop engine's limit for a link (lib.rs valid_link_url: 4093 bytes) and for the path the
 * download writes (console_download.rs: under 1000 bytes). */
enum { LINK_MAX = 4093, PATH_MAX_OUT = 1000, NAME_MAX_OUT = 255 };

static int is_space_or_control(unsigned char c) { return c <= 0x20 || c == 0x7f; }

/* A case-insensitive prefix, as http_dl_parse_url reads the scheme. */
static int prefix_ci(const char *s, const char *prefix) {
    for (; *prefix; s++, prefix++) {
        unsigned char c = (unsigned char)*s;
        if (c >= 'A' && c <= 'Z') c = (unsigned char)(c - 'A' + 'a');
        if (c != (unsigned char)*prefix) return 0;
    }
    return 1;
}

int torbox_link_ok(const char *url) {
    size_t len, auth_len, i;
    const char *auth;
    if (!url) return 0;
    len = strnlen(url, LINK_MAX + 1);
    if (len == 0 || len > LINK_MAX) return 0;
    for (i = 0; i < len; i++) {
        unsigned char c = (unsigned char)url[i];
        if (is_space_or_control(c) || c == '#' || c == '\\') return 0;
    }
    if (prefix_ci(url, "https://"))
        auth = url + 8;
    else if (prefix_ci(url, "http://"))
        auth = url + 7;
    else
        return 0;
    /* A user name, a password or an IPv6 literal is not a link the console fetches. */
    auth_len = strcspn(auth, "/?");
    if (auth_len == 0 || memchr(auth, '@', auth_len) || memchr(auth, '[', auth_len)) return 0;
    /* A port, when given, is 1 to 65535: the same range the download job reads. */
    {
        const char *colon = memchr(auth, ':', auth_len);
        if (colon) {
            const char *p = colon + 1, *stop = auth + auth_len;
            size_t digits = (size_t)(stop - p);
            long port = 0;
            if (digits == 0 || digits > 5) return 0;
            for (; p < stop; p++) {
                if (*p < '0' || *p > '9') return 0;
                port = port * 10 + (*p - '0');
            }
            if (port < 1 || port > 65535) return 0;
        }
    }
    return 1;
}

/* A folder the download may write into: absolute, no "..", no empty part, and no control
 * characters. The write policy (allowed roots) is checked by the caller with policy_write. */
static int dir_ok(const char *dir) {
    const char *seg;
    size_t len;
    if (!dir || dir[0] != '/') return 0;
    for (const char *p = dir; *p; p++)
        if (is_space_or_control((unsigned char)*p)) return 0;
    /* Every part between slashes is a real name: never empty ("//"), "." or "..". The one
     * allowed empty part is a single trailing slash, which is how "/ps5/" ends. */
    seg = dir + 1;
    while (*seg) {
        const char *end = strchr(seg, '/');
        len = end ? (size_t)(end - seg) : strlen(seg);
        if (len == 0) {
            if (!end || end[1] != '\0') return 0;
            break;
        }
        if ((len == 1 && seg[0] == '.') || (len == 2 && seg[0] == '.' && seg[1] == '.')) return 0;
        if (!end) break;
        seg = end + 1;
    }
    return 1;
}

/* One plain file name: not empty, not "." or "..", and none of the characters the desktop
 * strips from a name (/ \ : * ? " < > |) or a control character. A space is fine. */
static int name_ok(const char *name) {
    const char *p;
    if (!name || !name[0]) return 0;
    if (strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return 0;
    for (p = name; *p; p++) {
        unsigned char c = (unsigned char)*p;
        if (c < 0x20 || c == 0x7f || strchr("/\\:*?\"<>|", c)) return 0;
    }
    return 1;
}

int torbox_download_args(char *out, size_t cap, const char *url, const char *dir, const char *name,
                         int overwrite) {
    char path[PATH_MAX_OUT];
    char url_json[LINK_MAX * 2 + 8];
    char path_json[PATH_MAX_OUT * 2 + 8];
    int n;

    if (!out || cap == 0) return -1;
    out[0] = '\0';
    if (!torbox_link_ok(url) || !dir_ok(dir) || !name_ok(name)) return -1;
    if (strlen(name) > NAME_MAX_OUT) return -1;

    /* The folder without its trailing slash, so "/data/" and "/data" join the same way; the root
     * has nothing to trim and gives "/name". */
    {
        size_t dlen = strlen(dir);
        if (dlen > 1 && dir[dlen - 1] == '/') dlen--;
        if (dlen == 1)
            dlen = 0; /* the root: "/name", not "//name" */
        n = snprintf(path, sizeof path, "%.*s/%s", (int)dlen, dir, name);
    }
    if (n < 0 || (size_t)n >= sizeof path) return -1;

    /* Both values are escaped the way the job reads them (webui_json_escape). */
    if (webui_json_escape(url_json, sizeof url_json, url, strlen(url)) == 0) return -1;
    if (webui_json_escape(path_json, sizeof path_json, path, strlen(path)) == 0) return -1;

    n = snprintf(out, cap,
                 "{\"url\":\"%s\",\"path\":\"%s\",\"overwrite\":%s,\"insecure\":false,"
                 "\"connections\":4,\"dns_fallback\":true}",
                 url_json, path_json, overwrite ? "true" : "false");
    if (n < 0 || (size_t)n >= cap) {
        out[0] = '\0';
        return -1;
    }
    return n;
}
