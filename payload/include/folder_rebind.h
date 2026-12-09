#ifndef PS5UPLOAD_FOLDER_REBIND_H
#define PS5UPLOAD_FOLDER_REBIND_H

/* Folder games put back after a restart (#1084).
 *
 * Registering a game folder binds it (nullfs) at /system_ex/app/<id>, and the console only starts
 * the game through that bind. A bind lives in the kernel until the PS5 restarts: after a restart the
 * tile and the app.db row are still there, /system_ex/app/<id> is an empty folder, and the game
 * does not start (the app's check says folder_not_attached). Nothing bound it again but the
 * helper's own tile (webui_tile.c).
 *
 * The list of what to bind is the one register_title_from_path already keeps: /user/app/<id>/
 * mount.lnk names the source folder; it is written at register and removed at unregister. A pass
 * (folder_rebind.c) reads every one of them after the helper starts, and again every minute, and
 * binds again each of ours that is not attached and whose folder is there. Left alone:
 *   - a tracker ShadowMount+ wrote for a disk image (unregister_tracker_owner): its mounts are its own;
 *   - every title while a mount payload runs (ShadowMount+, Kraken Mount, HyperHEN's automount): it
 *     attaches a registered folder itself when the game starts, and ShadowMount+ releases a bind of
 *     ours within seconds (it treats any mount.lnk as its own on-demand title). Kraken Mount is
 *     found by its process name or, sent through a loader that names every payload alike
 *     ("payload.elf", #1184), by its folder plus a socket on its API port
 *     (folder_rebind_kraken_running);
 *   - a title something is mounted on already (our bind, or the console's own mount);
 *   - a title whose folder is not there (a USB drive not mounted yet): kept, and bound on a later
 *     pass once the folder is back;
 *   - after FOLDER_REBIND_MAX_FAILURES failed binds with the folder there: until the next start.
 * The pass never takes a mount off: a title something got attached to between the check and the bind
 * is left as it is (register_rebind_folder_title binds without the register's pre-clean).
 * Settings -> "Mount registered folder games again after a restart" (#1184): on by default; off is
 * FOLDER_REBIND_OFF_PATH, and then the pass does nothing at all (folder_rebind_pass_plan).
 * The helper's tile (PSUP00001) is webui_tile.c's.
 *
 * Header-only and libc-only so the host self-test can include it. */

#include <ctype.h>
#include <stddef.h>
#include <string.h>

#include "unregister_outcome.h"

#define FOLDER_REBIND_MAX_FAILURES 3

/* The setting (#1184): this file exists while it is off. A file of its own, so no other settings file
 * changes shape and a helper from before the setting simply binds as it always did. */
#ifndef FOLDER_REBIND_OFF_PATH
#define FOLDER_REBIND_OFF_PATH "/data/ps5upload/folder-rebind.off"
#endif
/* Kraken Mount's folder and its web page / API port (TCP, every address). */
#define FOLDER_REBIND_KRAKEN_DIR "/data/krakenmount"
#define FOLDER_REBIND_KRAKEN_PORT 8097

/* Starts the pass thread (folder_rebind.c): a first pass now, then one a minute. */
void folder_rebind_start(void);

/* The setting: 1 on (no FOLDER_REBIND_OFF_PATH), 0 off. */
int folder_rebind_enabled(void);
/* Saves the setting: 0, or -1 (errno set) when the file could not be written or removed. */
int folder_rebind_set_enabled(int on);
/* The FOLDER_REBIND management call: body {"enabled":true|false} changes the setting, {} reads it.
 * Answer {"ok":true,"enabled":B,"mounter":"<what runs>"|""}; a bad body answers ok:false. Returns
 * the answer's length, or -1 when `cap` is too small. */
int folder_rebind_call(const char *body, size_t n, char *out, size_t cap);

typedef enum {
    FOLDER_REBIND_NOT_OURS = 0,    /* no mount.lnk, or ShadowMount+'s image tracker */
    FOLDER_REBIND_TILE,            /* the helper's tile: webui_tile.c binds it */
    FOLDER_REBIND_ATTACHED,        /* something is mounted at /system_ex/app/<id> */
    FOLDER_REBIND_MOUNTER,         /* a mount payload runs and attaches it at launch */
    FOLDER_REBIND_NO_SOURCE,       /* the folder (or its eboot.bin) is not there now */
    FOLDER_REBIND_GAVE_UP,         /* failed FOLDER_REBIND_MAX_FAILURES times this start */
    FOLDER_REBIND_BUSY,            /* a register / unregister runs: next pass */
    FOLDER_REBIND_DO,              /* bind it again */
    FOLDER_REBIND_DONE,            /* bound again */
    FOLDER_REBIND_FAILED,          /* the bind failed */
} folder_rebind_action_t;

typedef struct {
    const char *title_id;
    const char *lnk;      /* mount.lnk's source path (folder_rebind_lnk_path), NULL when none */
    const char *img;      /* mount_img.lnk's text, NULL when none */
    const char *tile_id;  /* the helper's tile id */
    int attached;         /* a mount sits at /system_ex/app/<id> */
    int mounter_running;  /* folder_rebind_is_mounter_process() matched a running process */
    int source_ready;     /* the source is a folder with an eboot.bin */
    int failures;         /* failed binds of this title since the helper started */
} folder_rebind_facts_t;

/* What to do for one title. The order matters only for what the log says. */
static inline folder_rebind_action_t folder_rebind_decide(const folder_rebind_facts_t *f) {
    if (!f->lnk || !f->lnk[0]) return FOLDER_REBIND_NOT_OURS;
    if (unregister_tracker_owner(f->lnk, f->img) != UNREGISTER_TRACKER_OURS) return FOLDER_REBIND_NOT_OURS;
    if (f->tile_id && f->title_id && strcmp(f->title_id, f->tile_id) == 0) return FOLDER_REBIND_TILE;
    if (f->attached) return FOLDER_REBIND_ATTACHED;
    if (f->mounter_running) return FOLDER_REBIND_MOUNTER;
    if (!f->source_ready) return FOLDER_REBIND_NO_SOURCE;
    if (f->failures >= FOLDER_REBIND_MAX_FAILURES) return FOLDER_REBIND_GAVE_UP;
    return FOLDER_REBIND_DO;
}

static inline const char *folder_rebind_action_name(folder_rebind_action_t a) {
    switch (a) {
    case FOLDER_REBIND_NOT_OURS: return "not_ours";
    case FOLDER_REBIND_TILE: return "tile";
    case FOLDER_REBIND_ATTACHED: return "attached";
    case FOLDER_REBIND_MOUNTER: return "mounter_attaches";
    case FOLDER_REBIND_NO_SOURCE: return "folder_missing";
    case FOLDER_REBIND_GAVE_UP: return "gave_up";
    case FOLDER_REBIND_BUSY: return "busy";
    case FOLDER_REBIND_DO: return "bind";
    case FOLDER_REBIND_DONE: return "bound";
    case FOLDER_REBIND_FAILED: return "failed";
    }
    return "unknown";
}

/* mount.lnk's text -> the source path in `out`: the first line, without a trailing CR or slash
 * (register writes it normalised, older helpers and hand edits may not). 1 when it is an absolute
 * path with no ".." component, 0 otherwise (out is then ""). `n` is the byte count read. */
static inline int folder_rebind_lnk_path(const char *text, size_t n, char *out, size_t cap) {
    if (!out || cap == 0) return 0;
    out[0] = '\0';
    if (!text) return 0;
    size_t len = 0;
    while (len < n && text[len] != '\0' && text[len] != '\n' && text[len] != '\r') len++;
    while (len > 1 && text[len - 1] == '/') len--;
    if (len == 0 || len >= cap || text[0] != '/') return 0;
    for (size_t i = 0; i < len; i++) {
        if (text[i] != '.' || (i > 0 && text[i - 1] != '/')) continue;
        if (i + 1 < len && text[i + 1] == '.' && (i + 2 == len || text[i + 2] == '/')) return 0;
    }
    memcpy(out, text, len);
    out[len] = '\0';
    return 1;
}

/* Whether a process name the console lists is a mount payload that attaches a registered folder
 * when its game starts. The same names the PC app's check goes by (ShadowMount+, HyperHEN's
 * built-in mount, Kraken Mount); case does not matter. */
static inline int folder_rebind_is_mounter_process(const char *name) {
    char low[64];
    size_t i = 0;
    if (!name) return 0;
    for (; name[i] && i + 1 < sizeof low; i++) low[i] = (char)tolower((unsigned char)name[i]);
    low[i] = '\0';
    if (strstr(low, "shadowmountplus")) return 1;
    if (strstr(low, "kraken-mount") || strstr(low, "kraken_mount") || strstr(low, "krakenmount")) return 1;
    return strcmp(low, "hyperhen_mount") == 0 || strcmp(low, "hyperhen_mount.elf") == 0 ||
           strcmp(low, "hyperhen_automount") == 0 || strcmp(low, "hyperhen_automount.elf") == 0;
}

/* Kraken Mount runs (#1184): its folder is there and something holds its API port. Either alone
 * is not enough: the folder stays after Kraken Mount is gone, and another payload may use the port. */
static inline int folder_rebind_kraken_running(int kraken_dir, int port_held) {
    return kraken_dir && port_held;
}

typedef enum {
    FOLDER_REBIND_PASS_RUN = 0, /* look at every title (folder_rebind_decide) */
    FOLDER_REBIND_PASS_OFF,     /* the setting is off: bind nothing, take nothing off */
    FOLDER_REBIND_PASS_WAIT,    /* not yet: Kraken Mount may still be starting */
} folder_rebind_pass_t;

/* Whether a pass runs. The first pass after the helper starts waits a minute when Kraken Mount is on
 * this console but its port is not up yet: a jailbreak starts both at once, and Kraken Mount mounts
 * the same /system_ex/app/<id> during its first scan (#1184). A later pass runs either way, and a
 * running Kraken Mount is then a mounter (every title left alone). */
static inline folder_rebind_pass_t folder_rebind_pass_plan(int enabled, int first, int kraken_dir, int port_held) {
    if (!enabled) return FOLDER_REBIND_PASS_OFF;
    if (first && kraken_dir && !port_held) return FOLDER_REBIND_PASS_WAIT;
    return FOLDER_REBIND_PASS_RUN;
}

/* Whether the pass logs this outcome: a change from the last pass's, and every bind (done or
 * failed). Keeps a minute-by-minute pass quiet while nothing changes. */
static inline int folder_rebind_worth_logging(folder_rebind_action_t last, folder_rebind_action_t now) {
    return now != last || now == FOLDER_REBIND_DONE || now == FOLDER_REBIND_FAILED;
}

#endif
