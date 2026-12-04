#ifndef PS5UPLOAD_FAKELIB_OVERLAY_PATHS_H
#define PS5UPLOAD_FAKELIB_OVERLAY_PATHS_H

#include <stddef.h>
#include <stdio.h>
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
            const char *s = a + 1, *e = (const char *)memchr(a, ']', (size_t)(b - a));
            if (!e) e = s;
            while (s < e && (*s == ' ' || *s == '\t')) s++;
            while (e > s && (e[-1] == ' ' || e[-1] == '\t')) e--;
            size_t n = (size_t)(e - s);
            if (n >= sizeof section) n = sizeof section - 1;
            memcpy(section, s, n);
            section[n] = '\0';
            continue;
        }
        const char *eq = (const char *)memchr(a, '=', (size_t)(b - a));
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

/* A list of title ids, one per line, as the helper keeps them in /data/ps5upload (#1064):
 * fakelib_off.txt names the games whose fakelib the player told the helper to leave alone, and
 * fakelib_seen.txt the games the helper has seen start with a fakelib folder (the app offers the
 * switch for those). '#' starts a comment; spaces, tabs and '\r' around an id are ignored, and
 * case is not compared. 1 when `title_id` is on the list. */
/* 1 when the line [a, b) (no '\n') names `title_id`. */
static inline int fakelib_overlay_line_names(const char *a, const char *b, const char *title_id) {
    if (!a || !b || !title_id || !title_id[0]) return 0;
    size_t tn = strlen(title_id);
    const char *hash = (const char *)memchr(a, '#', (size_t)(b - a));
    if (hash) b = hash;
    while (a < b && (*a == ' ' || *a == '\t')) a++;
    while (b > a && (b[-1] == ' ' || b[-1] == '\t' || b[-1] == '\r')) b--;
    return (size_t)(b - a) == tn && strncasecmp(a, title_id, tn) == 0;
}

static inline int fakelib_overlay_title_listed(const char *text, const char *title_id) {
    if (!text || !title_id || !title_id[0]) return 0;
    const char *p = text;
    while (*p) {
        const char *end = strchr(p, '\n');
        size_t len = end ? (size_t)(end - p) : strlen(p);
        if (fakelib_overlay_line_names(p, p + len, title_id)) return 1;
        p = end ? end + 1 : p + len;
    }
    return 0;
}

/* The player's choice for one game's libraries (#1064), from two lists:
 *   fakelib_off.txt  off for this game: the helper leaves its fakelib alone
 *   fakelib_on.txt   on for this game: used even where a default would skip them (today the
 *                    only such default is ShadowMount+ having game libraries turned off)
 * A game on neither list gets the default: its libraries are used. On both (an older app turned
 * it off after a newer one turned it on, since older apps only know the off list), off wins: it
 * is the later choice and the safe one. */
enum {
    FAKELIB_CHOICE_DEFAULT = 0,
    FAKELIB_CHOICE_OFF = 1,
    FAKELIB_CHOICE_ON = 2,
};

static inline int fakelib_overlay_choice(const char *off_text, const char *on_text, const char *title_id) {
    if (fakelib_overlay_title_listed(off_text, title_id)) return FAKELIB_CHOICE_OFF;
    if (fakelib_overlay_title_listed(on_text, title_id)) return FAKELIB_CHOICE_ON;
    return FAKELIB_CHOICE_DEFAULT;
}

/* The choice as the log and the app word it. */
static inline const char *fakelib_overlay_choice_text(int choice) {
    switch (choice) {
    case FAKELIB_CHOICE_OFF: return "off for this game";
    case FAKELIB_CHOICE_ON: return "on for this game";
    default: return "used (default)";
    }
}

/* `text` (a title list) without the lines that name `title_id`, into `out`; every other line,
 * comments included, is kept as it is. The length written, or -1 when it does not fit `cap`
 * (out is then not to be used). The helper keeps fakelib_crash.txt this way (#1064): one line,
 * "<title id> # <unix seconds>", per game whose last run ended in a crash with its fakelib
 * mounted by the helper. */
static inline long fakelib_overlay_list_without(const char *text, const char *title_id,
                                                char *out, size_t cap) {
    size_t used = 0;
    if (!out || cap == 0) return -1;
    out[0] = '\0';
    if (!text) return 0;
    const char *p = text;
    while (*p) {
        const char *end = strchr(p, '\n');
        size_t len = end ? (size_t)(end - p) + 1 : strlen(p);
        int drop = fakelib_overlay_line_names(p, end ? end : p + len, title_id);
        if (!drop) {
            if (used + len + 1 > cap) return -1;
            memcpy(out + used, p, len);
            used += len;
            out[used] = '\0';
        }
        p += len;
    }
    return (long)used;
}

/* Is this end (NOTE_EXIT's status, as fakelib_overlay_exit_text reads it) a crash: a signal a
 * fault raises. */
static inline int fakelib_overlay_exit_is_crash(long long status) {
    if (status < 0 || status > 0xffff) return 0;
    switch ((int)(status & 0x7f)) {
    case 4: case 5: case 6: case 8: case 10: case 11: case 12: return 1;
    default: return 0;
    }
}

/* How a game ended, for the helper's log (#1064: a game that crashes only while the helper runs
 * starts with "did the helper put the game's fakelib in place, and how did the game end").
 * `status` is what the kernel hands back with NOTE_EXIT: the exit code shifted left by 8, or'ed
 * with the signal that ended the process. A signal that a fault raises (illegal instruction,
 * trap, abort, arithmetic, bus error, bad memory access, bad system call) is called a crash; any
 * other signal is named and left at that, since whether the system's crash report ends a game by
 * one of them is not known. Always writes a terminated string when cap > 0. */
static inline void fakelib_overlay_exit_text(long long status, char *out, size_t cap) {
    static const struct { int sig; const char *name; int crash; } S[] = {
        { 4, "SIGILL", 1 },  { 5, "SIGTRAP", 1 }, { 6, "SIGABRT", 1 },  { 8, "SIGFPE", 1 },
        { 9, "SIGKILL", 0 }, { 10, "SIGBUS", 1 }, { 11, "SIGSEGV", 1 }, { 12, "SIGSYS", 1 },
        { 15, "SIGTERM", 0 },
    };
    if (!out || cap == 0) return;
    int sig = (int)(status & 0x7f), code = (int)((status >> 8) & 0xff);
    if (status < 0 || status > 0xffff) {
        snprintf(out, cap, "status 0x%llx", (unsigned long long)status);
        return;
    }
    if (sig == 0) {
        snprintf(out, cap, "exit code %d", code);
        return;
    }
    for (size_t i = 0; i < sizeof S / sizeof S[0]; i++)
        if (S[i].sig == sig) {
            snprintf(out, cap, "signal %d (%s%s)", sig, S[i].name, S[i].crash ? ", a crash" : "");
            return;
        }
    snprintf(out, cap, "signal %d", sig);
}

#endif
