#ifndef PS5UPLOAD_FAKELIB_OVERLAY_PATHS_H
#define PS5UPLOAD_FAKELIB_OVERLAY_PATHS_H

#include <stddef.h>
#include <string.h>
#include <strings.h>

static inline int fakelib_overlay_title_from_sandbox(const char *name,
                                                      char *out,
                                                      size_t out_cap) {
    if (!name || !out || out_cap < 10 || strlen(name) != 13) return 0;
    if (memcmp(name, "PPSA", 4) != 0 && memcmp(name, "CUSA", 4) != 0) return 0;
    for (int i = 4; i < 9; i++) if (name[i] < '0' || name[i] > '9') return 0;
    if (name[9] != '_') return 0;
    for (int i = 10; i < 13; i++) if (name[i] < '0' || name[i] > '9') return 0;
    memcpy(out, name, 9);
    out[9] = '\0';
    return 1;
}

static inline int fakelib_overlay_run_dir_ok(const char *name) {
    if (!name || !name[0] || strcmp(name, "app0") == 0 ||
        strcmp(name, ".") == 0 || strcmp(name, "..") == 0) return 0;
    return strchr(name, '/') == NULL && strstr(name, "..") == NULL;
}

static inline int fakelib_overlay_target_matches(const char *mounted_on,
                                                  const char *fstype,
                                                  const char *target) {
    return mounted_on && fstype && target &&
           strcmp(fstype, "unionfs") == 0 && strcmp(mounted_on, target) == 0;
}

/* ShadowMount+ mounts a game's fakelib folder itself, and its config.ini says whether it should:
 * version 2 writes `default_mode = disabled` under `[fakelib]`, version 1 `backport_fakelib=0`
 * (or false/no/off). When the player turned game libraries off there, the helper mounting them
 * anyway overrode that choice (#1018: a backported Resident Evil Requiem on 13.60 started with
 * its fakelib and could not load its saves, CE-107098-5, until the helper was stopped).
 * 1 when `text` (the whole config.ini) turns them off. '#' and ';' start comments; the last
 * setting in the file wins. */
static inline int fakelib_overlay_ini_word_off(const char *v, size_t n) {
    static const char *const off[] = { "disabled", "disable", "off", "false", "no", "none", "0" };
    for (size_t i = 0; i < sizeof off / sizeof off[0]; i++)
        if (strlen(off[i]) == n && strncasecmp(v, off[i], n) == 0) return 1;
    return 0;
}

static inline int fakelib_overlay_smp_fakelib_off(const char *text) {
    if (!text) return 0;
    char section[32] = "";
    int off = 0;
    const char *p = text;
    while (*p) {
        const char *end = strchr(p, '\n');
        size_t len = end ? (size_t)(end - p) : strlen(p);
        const char *a = p, *b = p + len;
        p = end ? end + 1 : p + len;
        while (a < b && (*a == ' ' || *a == '\t')) a++;
        while (b > a && (b[-1] == ' ' || b[-1] == '\t' || b[-1] == '\r')) b--;
        if (a == b || *a == '#' || *a == ';') continue;
        if (*a == '[') {
            const char *s = a + 1, *e = memchr(a, ']', (size_t)(b - a));
            if (!e) e = s;
            while (s < e && (*s == ' ' || *s == '\t')) s++;
            while (e > s && (e[-1] == ' ' || e[-1] == '\t')) e--;
            size_t n = (size_t)(e - s);
            if (n >= sizeof section) n = sizeof section - 1;
            memcpy(section, s, n);
            section[n] = '\0';
            continue;
        }
        const char *eq = memchr(a, '=', (size_t)(b - a));
        if (!eq) continue;
        const char *ke = eq;
        while (ke > a && (ke[-1] == ' ' || ke[-1] == '\t')) ke--;
        const char *v = eq + 1;
        while (v < b && (*v == ' ' || *v == '\t')) v++;
        size_t kn = (size_t)(ke - a), vn = (size_t)(b - v);
        if (strcasecmp(section, "fakelib") == 0 && kn == 12 && strncasecmp(a, "default_mode", 12) == 0)
            off = fakelib_overlay_ini_word_off(v, vn);
        else if (kn == 16 && strncasecmp(a, "backport_fakelib", 16) == 0)
            off = fakelib_overlay_ini_word_off(v, vn);
    }
    return off;
}

#endif
