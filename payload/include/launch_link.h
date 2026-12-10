#ifndef PS5UPLOAD_LAUNCH_LINK_H
#define PS5UPLOAD_LAUNCH_LINK_H

/* Console links: start a game or open its Game Hub by the system's own link, and a notice on the
 * TV with a button that follows such a link.
 *
 *   psgm:play?id=<TITLE ID>             starts the game (the home screen's own Play)
 *   psgamehub:main?titleId=<TITLE ID>   opens the game's Game Hub page
 *
 * The link is handed to sceShellUIUtilLaunchByUri (libSceShellUIUtil, loaded at run time from
 * /system_ex/common_ex/lib; sceShellUIUtilInitialize first). It is called in the helper's own
 * process: nothing is injected into the system UI and nothing is traced. A firmware without the
 * library or either symbol answers "unavailable" (logged once) and every caller keeps its old path.
 *
 * The notice is a JSON request to sceNotificationSend (libSceNotification, which the helper links):
 * InteractiveToastTemplateB with one DeepLink action when there is a button, ToastTemplateB when
 * not. When the console refuses it (or the symbol is missing) the plain notice is shown instead.
 *
 * Only links this file builds are ever opened: the method takes a title id and a target, never a
 * link, and a title id is four capital letters and five digits, so nothing in a link needs escaping.
 *
 * NOT TESTED ON A PS5 YET. The pure parts below are header-only and libc-only so the host
 * self-test (payload/tests/launch_link_selftest.c) can include them. */

#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include "json_escape.h"
#include "webui_codec.h"

enum { LAUNCH_LINK_PLAY = 0, LAUNCH_LINK_HUB = 1 };

/* 1 for a title id the links take: four capital letters and five digits (PPSA01234, CUSA00900). */
static inline int launch_link_title_id_ok(const char *t) {
    int i;
    if (!t) return 0;
    for (i = 0; i < 4; i++)
        if (t[i] < 'A' || t[i] > 'Z') return 0;
    for (; i < 9; i++)
        if (t[i] < '0' || t[i] > '9') return 0;
    return t[9] == '\0';
}

/* "play" or "hub" -> LAUNCH_LINK_*, anything else -1. */
static inline int launch_link_target(const char *s) {
    if (s && strcmp(s, "play") == 0) return LAUNCH_LINK_PLAY;
    if (s && strcmp(s, "hub") == 0) return LAUNCH_LINK_HUB;
    return -1;
}

/* The link for `title_id` and `target` into out. Returns its length, or -1 for a bad title id or
 * target, or a buffer too small. */
static inline int launch_link_uri(char *out, size_t cap, const char *title_id, int target) {
    int k;
    if (!out || cap == 0) return -1;
    out[0] = '\0';
    if (!launch_link_title_id_ok(title_id)) return -1;
    if (target == LAUNCH_LINK_PLAY)
        k = snprintf(out, cap, "psgm:play?id=%s", title_id);
    else if (target == LAUNCH_LINK_HUB)
        k = snprintf(out, cap, "psgamehub:main?titleId=%s", title_id);
    else
        return -1;
    if (k < 0 || (size_t)k >= cap) {
        out[0] = '\0';
        return -1;
    }
    return k;
}

/* One UTC time as the notice wants it: 2026-12-09T20:15:03.042Z. */
static inline void launch_link_iso_time(char out[32], int64_t epoch_s, unsigned ms) {
    struct tm parts;
    time_t at = (time_t)epoch_s;
    memset(&parts, 0, sizeof parts);
    if (!gmtime_r(&at, &parts)) memset(&parts, 0, sizeof parts);
    snprintf(out, 32, "%04d-%02d-%02dT%02d:%02d:%02d.%03uZ", parts.tm_year + 1900, parts.tm_mon + 1,
             parts.tm_mday, parts.tm_hour, parts.tm_min, parts.tm_sec, ms % 1000u);
}

/* How long the notice stays: the same 30 seconds a known-working request used. */
#define LAUNCH_LINK_TOAST_TTL_S 30

typedef struct {
    const char *message; /* the main line (required) */
    const char *sub;     /* the second line, or NULL */
    const char *button;  /* the button's label, or NULL for no button */
    const char *uri;     /* the link the button follows (with button) */
    const char *icon;    /* a file on the console shown as the icon, or NULL for the download icon */
    int64_t now_s;       /* wall clock, seconds */
    unsigned now_ms;
    uint32_t id;         /* localNotificationId */
} launch_link_toast_t;

/* The sceNotificationSend request for `t` into out. Strings are JSON-escaped (json_escape_into: a
 * control byte or a byte that is not UTF-8 reads '?'), each cut at 255 bytes. Returns the length,
 * or -1 without a message, with a button but no link, or with a buffer too small. */
static inline int launch_link_toast_json(char *out, size_t cap, const launch_link_toast_t *t) {
    char msg[256 * 2], sub[256 * 2], btn[256 * 2], uri[256 * 2], icon[256 * 2], created[32], expires[32];
    char icon_json[600], action_json[1200];
    int with_button, k;
    if (!out || cap == 0 || !t || !t->message || !t->message[0]) return -1;
    out[0] = '\0';
    with_button = t->button && t->button[0];
    if (with_button && (!t->uri || !t->uri[0])) return -1;
#define LL_ESC(src, dst)                                         \
    do {                                                         \
        char cut_[256];                                          \
        snprintf(cut_, sizeof cut_, "%s", (src) ? (src) : "");   \
        json_escape_into(cut_, dst, sizeof dst);                 \
    } while (0)
    LL_ESC(t->message, msg);
    LL_ESC(t->sub, sub);
    LL_ESC(with_button ? t->button : NULL, btn);
    LL_ESC(with_button ? t->uri : NULL, uri);
    LL_ESC(t->icon, icon);
#undef LL_ESC
    launch_link_iso_time(created, t->now_s, t->now_ms);
    launch_link_iso_time(expires, t->now_s + LAUNCH_LINK_TOAST_TTL_S, t->now_ms);
    if (icon[0])
        k = snprintf(icon_json, sizeof icon_json, "{\"type\":\"Url\",\"parameters\":{\"url\":\"%s\"}}", icon);
    else
        k = snprintf(icon_json, sizeof icon_json, "{\"type\":\"Predefined\",\"parameters\":{\"icon\":\"download\"}}");
    if (k < 0 || (size_t)k >= sizeof icon_json) return -1;
    action_json[0] = '\0';
    if (with_button) {
        k = snprintf(action_json, sizeof action_json,
                     ",\"actions\":[{\"actionName\":\"%s\",\"actionType\":\"DeepLink\",\"defaultFocus\":true,"
                     "\"parameters\":{\"actionUrl\":\"%s\"}}]",
                     btn, uri);
        if (k < 0 || (size_t)k >= sizeof action_json) return -1;
    }
    k = snprintf(out, cap,
                 "{\"rawData\":{\"viewTemplateType\":\"%s\",\"channelType\":\"Downloads\",\"useCaseId\":null,"
                 "\"toastOverwriteType\":\"No\",\"isImmediate\":true,\"priority\":100,"
                 "\"viewData\":{\"icon\":%s,\"message\":{\"body\":\"%s\"}%s%s%s%s},"
                 "\"platformViews\":{\"previewDisabled\":{\"viewData\":{\"icon\":{\"type\":\"Predefined\","
                 "\"parameters\":{\"icon\":\"download\"}},\"message\":{\"body\":\"%s\"}}}}},"
                 "\"createdDateTime\":\"%s\",\"updatedDateTime\":\"%s\",\"expirationDateTime\":\"%s\","
                 "\"localNotificationId\":\"%u\"}",
                 with_button ? "InteractiveToastTemplateB" : "ToastTemplateB", icon_json, msg,
                 sub[0] ? ",\"subMessage\":{\"body\":\"" : "", sub, sub[0] ? "\"}" : "", action_json, msg,
                 created, created, expires, (unsigned)t->id);
    if (k < 0 || (size_t)k >= cap) {
        out[0] = '\0';
        return -1;
    }
    return k;
}

/* An app.link request, read and checked (launch_link_call). */
typedef struct {
    char title_id[16];
    int target;          /* LAUNCH_LINK_* */
    int has_notice;
    char notice[256];
    char button[64];     /* "" for no button */
    char uri[64];
} launch_link_req_t;

/* Reads `body` into r. Returns NULL when it is usable, else the error the answer names:
 * "bad_title_id", "bad_notice" or "bad_target". A game is started now only by launch_title
 * (APP_LAUNCH), whose order and checks (the signed-in user, a title already running) stay in
 * charge, so "play" is taken only as a notice's button: the person at the TV presses it. */
static inline const char *launch_link_parse(const char *body, size_t n, launch_link_req_t *r) {
    char target[8] = "";
    int has_button;
    const char *b = body ? body : "";
    memset(r, 0, sizeof *r);
    r->target = -1;
    if (webui_json_str(b, n, "title_id", r->title_id, sizeof r->title_id) != 1 ||
        !launch_link_title_id_ok(r->title_id))
        return "bad_title_id";
    r->has_notice = webui_json_str(b, n, "notice", r->notice, sizeof r->notice);
    has_button = webui_json_str(b, n, "button", r->button, sizeof r->button);
    if (r->has_notice < 0 || (r->has_notice == 1 && !r->notice[0]) || has_button < 0 ||
        (has_button == 1 && r->has_notice != 1))
        return "bad_notice";
    if (webui_json_str(b, n, "target", target, sizeof target) == 1) r->target = launch_link_target(target);
    if (r->target < 0 || (r->has_notice != 1 && r->target != LAUNCH_LINK_HUB) ||
        launch_link_uri(r->uri, sizeof r->uri, r->title_id, r->target) < 0)
        return "bad_target";
    return NULL;
}

/* ---- the console side (launch_link.c) ---- */

/* Opens `uri` with sceShellUIUtilLaunchByUri for the foreground user. The first call loads and
 * initialises the library under a lock of its own (never sony_api_lock, so one that does not come
 * back holds up only console links); the call itself takes sony_api_lock (do not hold it). Returns the console's answer (0 accepted), or -1 when the library or a symbol
 * is not there on this firmware (`*unavailable` set to 1 then). */
int launch_link_open(const char *uri, int *unavailable);

/* A notice on the TV with a button that opens `uri` (button NULL: no button), and kept in the
 * notification list like every other. Falls back to the plain notice when the console refuses the
 * request. Takes sony_api_lock itself. Returns 1 shown with its button, 0 shown plain. */
int launch_link_notice(const char *message, const char *button, const char *uri, const char *icon);

/* The APP_LINK management call (method 216 app.link). Body:
 *   {"title_id":"PPSA01234","target":"play"|"hub"}                        open it now
 *   {"title_id":..,"target":..,"notice":"<text>","button":"<label>"}      a notice with that button
 * Answers {"ok":true,"code":N} / {"ok":true,"button":true|false}, or {"ok":false,"err":
 * "bad_title_id"|"bad_target"|"bad_notice"|"unavailable"|"refused","code":N}. Returns the answer's
 * length, or -1 when cap is too small. */
int launch_link_call(const char *body, size_t n, char *out, size_t cap);

#endif /* PS5UPLOAD_LAUNCH_LINK_H */
