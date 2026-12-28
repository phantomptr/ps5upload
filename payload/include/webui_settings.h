/* The console web UI's settings file: {"lan":false,"tile":true,"enabled":true,"start_cheats":false}.
 *
 * lan:     0 serves the page on 127.0.0.1 only (the PS5's own browser); 1 also on the LAN.
 * tile:    1 keeps the "ps5upload" home-screen tile (webui_tile.c) registered; 0 removes it.
 * enabled: 0 turns PS5Upload Minion off as a whole (#480): the :9180 page is not served and the
 *          tile is removed and kept removed, whatever `tile` says; `tile` is kept so turning Minion
 *          back on restores the tile as it was. A file without the key (older helpers) is enabled.
 * start_cheats: 1 opens the page on Cheats (the running game's) instead of Home (#584). Only the
 *          page reads it. A boolean like the rest, so an older helper reading the file ignores it
 *          instead of reading the whole file as garbled.
 * smb_read_ahead: 1 copies from a network share the fast way (#1017: Settings -> "Faster copy
 *          from network shares"): several reads of a file in flight at once on a second thread
 *          while the first writes (smb/smbd_copy.h). On by default and only written when off: off
 *          is the copy as it was before 13.0.9, one read at a time (the kill switch). A file from
 *          13.0.9-13.0.14 holds `true` when it was turned on there; absent reads as on.
 * hide_rp_connection_status: 1 prevents the Remote Play connection indicator on verified 4.03
 *          at the next helper start, before P2 connects. Off by default. Saving it never changes
 *          a running UI; disabling an applied change requires a console restart to clear it.
 * webdav_conns: concurrent WebDAV download reads (4, 6, 8, 12, 14 or 16), default 4. An absent
 *          key is the default. An unsupported value reads as the default without garbling any other
 *          setting, and only a non-default value is written so older helpers ignore the key.
 * tz_min:  the page's time zone in minutes ahead of UTC, chosen by hand (#978: Settings -> Time
 *          zone); absent (or null) is Automatic, the console's own zone. Only written when set. An
 *          older helper looks up its own keys only and so ignores it. A value that is no real
 *          offset (webui_tz_setting_ok) reads as Automatic instead of making the file garbled: a
 *          bad time zone must never reset the LAN and tile settings.
 *
 * Pure file I/O (host-tested in payload/tests/webui_settings_selftest.c). Callers serialize
 * saves to one path themselves (webui_api.c holds its settings lock across a save). */
#ifndef PS5UPLOAD_WEBUI_SETTINGS_H
#define PS5UPLOAD_WEBUI_SETTINGS_H

#include <stddef.h>

#define WEBUI_SETTINGS_PATH "/data/ps5upload/webui.json"
#define WEBUI_SETTINGS_WEBDAV_CONNS_DEFAULT 4
#define WEBUI_SETTINGS_INSTALL_WAIT_S_DEFAULT 120

typedef struct {
    int lan;
    int tile;
    int enabled;
    int start_cheats;
    int tz_set; /* 1: tz_min was chosen by hand; 0: Automatic */
    int tz_min;
    int smb_read_ahead;
    int hide_rp_connection_status;
    int webdav_conns;
    int install_wait_s;
} webui_settings_t;

/* Shared by the settings file, the settings API and its host tests. */
static inline int webui_settings_webdav_conns_ok(long long n) {
    return n == 4 || n == 6 || n == 8 || n == 12 || n == 14 || n == 16;
}

/* How long the page waits for the installer daemon to accept an install request. */
static inline int webui_settings_install_wait_ok(long long n) {
    return n == 120 || n == 300 || n == 420 || n == 600;
}

/* Only real, verified 4.03 is supported; 0 is unknown, including a failed guarded read. */
static inline int webui_settings_rp_status_supported(unsigned int kernel_version) {
    return kernel_version == 0x04030000u;
}

/* lan = 0, tile = 1, enabled = 1, start_cheats = 0, time zone Automatic, smb_read_ahead = 1,
 * hide_rp_connection_status = 0, webdav_conns = 4, install_wait_s = 120. */
void webui_settings_defaults(webui_settings_t *out);

/* Whether the tile should be on the home screen: Minion on and its tile setting on. */
int webui_settings_tile_wanted(const webui_settings_t *s);

/* What the helper does with Minion at start, from the saved settings (pure; host-tested):
 *   serve      start the :9180 server (only when enabled)
 *   tile_add   register the tile (or keep it registered): enabled and tile on. The caller first
 *              checks whether the user deleted it on the PS5 itself (webui_tile_respect_outside_removal)
 *              and, if so, plans again with tile off.
 *   tile_sweep remove whatever is left of the tile and hide a greyed-out icon (#480): every start
 *              where the tile is not wanted, so a Minion that is off stays without a tile. */
typedef struct {
    int serve;
    int tile_add;
    int tile_sweep;
} webui_startup_t;
webui_startup_t webui_startup_plan(const webui_settings_t *s);

/* Fills *out from the file. Returns 0 when the file was read; 1 when it is missing or garbled
 * (not one JSON object, or a key present with a value other than true/false): *out is then the
 * defaults, whole. A valid object that lacks a key keeps that key's default. Never fails. */
int webui_settings_load(const char *path, webui_settings_t *out);

/* Writes the file atomically: `<path>.tmp` in the same directory, fsync, then rename() over
 * `path` within that directory (never across mounts). A failed save leaves the previous file
 * as it was and no temp file behind. 0, or -1. */
int webui_settings_save(const char *path, const webui_settings_t *s);

/* "Remove PS5Upload Minion" (webui_api_tile remove:true): deletes each path (a file, or a folder up
 * to four levels deep). *removed: how many were there
 * and are gone. 0 when nothing is left of any of them, -1 when one could not be removed. */
int webui_minion_forget(const char *const *paths, size_t n, int *removed);

#endif
