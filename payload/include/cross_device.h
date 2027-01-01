#ifndef PS5UPLOAD_CROSS_DEVICE_H
#define PS5UPLOAD_CROSS_DEVICE_H

#include <stddef.h>
#include <string.h>
#include <sys/stat.h>

/* Guard against the cross-device rename that panics this kernel.
 *
 * POSIX says rename(2) across filesystems fails with EXDEV. On the PS5
 * it does not: moving a file from a USB mount to the internal SSD (or
 * between two USB mounts) takes the console down hard — black screen,
 * power-cord pull, reproducible. So the payload must decide BEFORE
 * calling rename() whether both ends live on the same device, and refuse
 * rather than let the kernel find out.
 *
 * Callers that hold a user-supplied destination path MUST consult this.
 * The call sites are fs.rename (mgmt_fs.c) and the shell's `mv`
 * (shell_builtin.c) — anywhere a remote client picks both paths — and
 * AVA1's commit of an uploaded file
 * or folder (ava1_apply.c, through the same_device hook). Renames of our
 * own tmp files into their final name in the SAME directory are safe by
 * construction and do not need it.
 *
 * RENAME AUDIT (P3 Task 19). Every rename(2) call in payload/src, third_party/ava1/c and payload/installer, by file
 * and count. "dir" = the two names are siblings (a tmp file or a `.old` generation beside the original, the
 * destination built from the source's path), so no device can differ; "guard" = checked with this header (or
 * the hook that wraps it) first, failing closed. A new rename() site must be added here, with its kind; the
 * ps5upload-ctest test c_every_rename_site_is_audited counts them.
 *
 *   src/activity.c        1  dir    play-time file: tmp -> final
 *   src/cheats.c          1  dir    cheat state: tmp -> final
 *   src/cheats_guard.c    1  dir    engine switch, paused game, apply marker: <path>.tmp -> <path>
 *   src/app_dump_core.c   3  dir    a dump's decrypted file, its fself, or the plain copy when that fails: <name>.part -> <name> (same folder)
 *   src/app_dump_gpu.c    3  dir    a dump's decrypted file and its fself: <name>.part or <name>.tmp -> <name> and back (same folder)
 *   src/app_dump_journal.c 1 dir    what of a dump has arrived: <name>.ps5u-part -> <name> (same folder)
 *   src/main.c            1  dir    stderr.log -> stderr.log.old
 *   src/power_phase.c     2  dir    power.log -> power.log.old, stderr.log -> stderr.log.old (same folder)
 *   src/start_trace.c     1  dir    startup.log -> startup.log.old (same folder)
 *   src/data_root.c       1  guard  a damaged helper folder: <name> -> <name>.broken-<time> beside it, refused
 *                                   unless xdev_rename_crosses_l says XDEV_SAME (the folder can be a mount point)
 *   src/notif.c           1  dir    notification store: tmp -> final
 *   src/mgmt_fs.c         2  1 guard (fs.rename), 1 dir (fs.write tmp -> final)
 *   src/sdk_changer.c     3  dir    backup copy, patched file, restore (suffix stripped from the same name)
 *   src/vinput_relay.c    1  dir    the companion's token: <path>.tmp -> <path>
 *   src/takeover_flag.c   1  dir    takeover flag: tmp -> final
 *   src/runtime.c         2  dir    mount tracker, save write-back (all tmp -> final)
 *   src/file_compare.c    1  dir    keep_aside: an unsaved save copy kept as <copy>.unsaved or <copy>.N.unsaved
 *                                 (same folder), for runtime.c's save close and the copies of a save an
 *                                 earlier helper left open
 *   src/fs_jobs.c         1  guard  a copy's tmp inside the destination folder -> target (a folder target
 *                                   is refused, then xdev_rename_crosses_l, failing closed)
 *   src/console_download.c 1 dir    Download to PS5: .ps5upload-dl-<hex>.part beside the target -> target
 *   src/dl_resume.c       1  dir    Download to PS5 resume record: <file>.tmp -> file (dl-resume folder)
 *                                   (same folder; the device is compared again before the rename)
 *   src/icon_keeper.c     1  dir    hidden_icons.txt: tmp -> final
 *   src/smp_meta.c        1  dir    restored tile art / param.json: <file>.tmp-<pid> -> file, same appmeta folder
 *   src/register.c        2  dir    param.json: tmp -> final; a staged metadata copy: <dst>.tmp sibling -> <dst>
 *   src/ffpfsc_unpack.c   1  dir    decompressed image: <name>.part -> <name>, beside the .ffpfsc
 *   src/shell_builtin.c   1  guard  `mv` (xdev_rename_crosses_l, lstat of the source; anything but SAME copies)
 *   src/webui_settings.c  1  dir    webui.json: tmp -> final
 *   src/webui_inputlog.c  1  dir    webui-input.log ring rewrite: tmp -> final
 *   src/webui_tile.c      3  dir    tile folder files: tmp -> final; mount.lnk <-> ps5upload.lnk in
 *                                   /user/app/PSUP00001 (kept from ShadowMount+, #480)
 *   src/smb_client.c      1  dir    SMB daemon key: <key>.tmp -> key
 *   src/usbnet.c          2  dir    USB adapter daemon key and settings: <file>.tmp -> file (usbnet dir)
 *   src/smb_shares.c      1  dir    saved shares: <file>.tmp -> file
 *   src/files_prefs.c     1  dir    files-prefs.json: tmp -> final
 *   src/library_manifest.c 1 dir    the shared library manifest.json: tmp -> final, same folder
 *   src/fakelib_overlay.c 2  dir    the overlay record left for the next helper, and the crash-with-libraries list
 *                                   (fakelib_crash.txt): <file>.tmp -> file, same folder
 *   src/console_convert.c 1  dir    the leftover-output record (pending.rec): <file>.<pid>.<n>.tmp -> file
 *   src/mesh.c            1  dir    device list, settings and shared documents: <file>.tmp -> file
 *   src/play_app.c        1  guard  PS5Upload Play's install (same_dev_rename: st_dev of the source and of
 *                                   the destination's folder compared first, refused when they differ):
 *                                   <drive>/prosperostore/staging/FAKE99261 -> <location>/FAKE99261, each
 *                                   staged file over its target (same drive by construction), and the
 *                                   receipt / install.json <file>.tmp -> file
 *   src/profile.c         3  dir    PSN sign-in backup: <uid>.txt.tmp -> <uid>.txt (made, or a slot added) and
 *                                   <uid>.txt -> .restored;
 *                                   an NP file put back: <file>.ps5upload-tmp -> file
 *   src/webui_files.c     2  dir    text save and upload: .ps5u-<hex>.part beside the target -> target
 *                                   (the device is compared too, same_device_as, failing closed)
 *   src/trophy_fix.c      1  dir    a trophy file fixed or put back: <file>.ps5upload-tmp -> file (same folder)
 *   src/title_restore.c   2  1 guard (an installed game's app.pkg / patch.pkg moved aside to
 *                                   <drive>/ps5upload/restore/<id> and back: safe_move, only on
 *                                   XDEV_SAME and never over an entry, #961), 1 dir (restore.txt: tmp -> final)
 *   src/library_care.c    2  1 guard (Minion's trash, restore and organize: l_rename refuses unless
 *                                   xdev_rename_crosses_l says XDEV_SAME and the target is absent; the
 *                                   trash is <drive>/.ps5upload-trash, never another drive), 1 dir
 *                                   (the trash .info and the organize journal: <file>.tmp -> file)
 *   src/ava1_ends.c       1  dir    the AVA1 connection-end ring: ava1_ends.log.tmp -> ava1_ends.log (#986)
 *   ava1/ava1_events.c    1  dir    ava1_events.log -> ava1_events.log.old
 *   ava1/ava1_apply.c     5  guard  file and folder commit (same_device hook, only a definite 1 renames);
 *                                   held param.json/param.sfo: name.ava-hold -> name, same dir;
 *                                   small files over an old one (2): a name beside it -> it, same dir
 *   ava1/ava1_journal.c   1  dir    journal: tmp -> final
 *   ava1/ava1_store.c     1  dir    key and trust stores: tmp -> final
 *   ava1/ava1_recv.c      3  dir    outboard renames and the drive's note, inside the job folder
 *   installer/log_rotate.c 1 dir    the installer daemon's log at its start: installer.log -> installer.log.old
 *                                   (the second name is made from the first; same folder)
 *   (the extractor payload, not counted by the test: extractor/src/xsink.c 1 dir, an extracted file's
 *   .ps5u-x-<pid>-<n>.part beside it -> its name; extractor/src/xreq.c 1 dir, status.json.tmp -> status.json;
 *   and the SMB daemon, also not counted: smb/smbd_main.c 1 dir, smbd.log -> smbd.log.old;
 *   smb/smbd_library.c 1 dir, a library result or cover: <file>.tmp -> file; smb/smbd_localfs.c 1 dir,
 *   l_rename, refused unless both names have one parent (a copy's <name>.ps5u-part -> <name>))
 *
 * `XDEV_UNKNOWN` is deliberately a third value rather than being folded
 * into "safe", and it is FAIL CLOSED: a caller proceeds to rename() only on
 * XDEV_SAME. Use xdev_rename_is_safe() rather than comparing to CROSSES.
 * (An earlier version of this note said UNKNOWN should let rename() proceed
 * because the usual causes fail with an ordinary errno; that reasoned from
 * the common case and left the one error that costs a kernel panic
 * fail-open - review 007 #4.)
 *
 * Header-only so the payload and the host-built selftest share one
 * implementation — same pattern as hw_guard.h and appdb_scan.h.
 * Tests: payload/tests/cross_device_selftest.c. */

typedef enum {
    XDEV_SAME = 0,    /* both ends on one device — rename() is safe */
    XDEV_CROSSES = 1, /* different devices — rename() would PANIC */
    XDEV_UNKNOWN = 2  /* could not determine; see the note above */
} xdev_result_t;

/* Look up the device id for a path. Returns 0 and writes `*out` on
 * success, non-zero if the path could not be stat'd. Injected so the
 * selftest can describe a mount table without needing real mounts. */
typedef int (*xdev_dev_fn)(const char *path, unsigned long long *out);

/* Write the directory containing `path` into `buf`.
 *
 * Always produces a stat-able path: "." for a bare relative name or an
 * empty input, "/" for a file sitting directly in the root. Returning
 * an empty string here would be a bug with teeth — stat("") fails, the
 * result becomes UNKNOWN, and the guard waves through the very rename
 * it exists to stop. */
static inline void xdev_parent_dir(const char *path, char *buf,
                                   size_t buflen) {
    if (!buf || buflen == 0) return;
    if (!path || !*path) {
        snprintf(buf, buflen, ".");
        return;
    }

    size_t len = strlen(path);
    /* Ignore a trailing slash so "/data/dir/" yields "/data/dir" rather
     * than the directory's own parent. */
    while (len > 1 && path[len - 1] == '/') len--;

    const char *slash = NULL;
    for (size_t i = len; i > 0; i--) {
        if (path[i - 1] == '/') {
            slash = path + (i - 1);
            break;
        }
    }
    if (!slash) {
        snprintf(buf, buflen, ".");
        return;
    }
    if (slash == path) {
        snprintf(buf, buflen, "/");
        return;
    }

    size_t dlen = (size_t)(slash - path);
    if (dlen >= buflen) dlen = buflen - 1;
    memcpy(buf, path, dlen);
    buf[dlen] = '\0';
}

/* Would rename(from, to) cross a device boundary?
 *
 * Compares the source against the destination's PARENT DIRECTORY, not the
 * destination itself — the destination usually does not exist yet, which is
 * the whole point of a rename.
 *
 * The SOURCE is judged by its own device (`from_dev`, lstat: a symbolic link
 * is the thing rename() moves, and it lives on its directory's device). A
 * stat() here would judge the link by its TARGET: a link on device A pointing
 * at a file on device B, renamed into a directory on B, would read as B == B
 * and rename() would move the link across devices — the kernel panic. The
 * destination directory is followed (`dir_dev`, stat), as rename() resolves it.
 *
 * The destination ITSELF is judged too when it exists: a rename that replaces
 * `to` involves three vnodes (source, destination directory, the entry being
 * replaced), and `to` can be a MOUNT POINT whose parent shares the source's
 * device — `/data/a` over `/data/mnt` with a drive mounted on it. Source and
 * parent agree, the entry in the way belongs to another filesystem, and this
 * kernel takes that like any other cross-device rename. So an existing `to`
 * must be on its parent's device as well (`from_dev`, the lstat lookup: what
 * is replaced is the entry, never a link's target). A `to` that cannot be
 * looked up is taken as absent, which is the ordinary case of a rename.
 *
 * The SOURCE can be a mount point as well: lstat("/mnt/usb0") answers with the
 * mounted drive's device, while the entry rename() would move sits in /mnt, on
 * another. Renamed to a path on that drive ("/mnt/usb0/dir/x"), source and
 * destination directory agree and the rename went ahead with the source's own
 * directory on a different filesystem. So the source must be on ITS parent's
 * device too; a parent that cannot be looked up is UNKNOWN. */
static inline xdev_result_t xdev_rename_crosses_l(const char *from,
                                                  const char *to,
                                                  xdev_dev_fn from_dev,
                                                  xdev_dev_fn dir_dev) {
    if (!from || !to || !from_dev || !dir_dev) return XDEV_UNKNOWN;

    unsigned long long dev_from = 0, dev_to = 0, dev_entry = 0;
    if (from_dev(from, &dev_from) != 0) return XDEV_UNKNOWN;
    {
        char from_dir[4096];
        unsigned long long dev_from_dir = 0;
        if (strlen(from) >= sizeof(from_dir)) return XDEV_UNKNOWN;
        xdev_parent_dir(from, from_dir, sizeof(from_dir));
        if (dir_dev(from_dir, &dev_from_dir) != 0) return XDEV_UNKNOWN;
        if (dev_from_dir != dev_from) return XDEV_CROSSES;
    }

    /* The parent is judged WHOLE: a path too long for the buffer would be clamped by xdev_parent_dir and
     * stat a different, nonexistent directory (a parent on another mount cut off), so it is UNKNOWN, which
     * every caller refuses (review 007 #4, final review fs #1). 4096 covers every path the payload accepts
     * (FS_PATH_MAX is 1024). */
    char to_dir[4096];
    if (strlen(to) >= sizeof(to_dir)) return XDEV_UNKNOWN;
    xdev_parent_dir(to, to_dir, sizeof(to_dir));
    if (dir_dev(to_dir, &dev_to) != 0) return XDEV_UNKNOWN;

    if (dev_from != dev_to) return XDEV_CROSSES;
    if (from_dev(to, &dev_entry) == 0 && dev_entry != dev_to) return XDEV_CROSSES;
    return XDEV_SAME;
}

/* The only answer that lets a rename go ahead. */
static inline int xdev_rename_is_safe(xdev_result_t r) { return r == XDEV_SAME; }

/* One lookup for both ends (the selftest's fake mount table). Real callers use
 * xdev_rename_crosses_l with xdev_lstat_dev for the source. */
static inline xdev_result_t xdev_rename_crosses(const char *from,
                                                const char *to,
                                                xdev_dev_fn dev_fn) {
    return xdev_rename_crosses_l(from, to, dev_fn, dev_fn);
}

/* The real device lookup, for payload callers. */
static inline int xdev_stat_dev(const char *path, unsigned long long *out) {
    struct stat st;
    if (!path || !out) return -1;
    if (stat(path, &st) != 0) return -1;
    *out = (unsigned long long)st.st_dev;
    return 0;
}

/* The same without following a final symbolic link: the device of the link
 * itself. This is the lookup for a rename's SOURCE. */
static inline int xdev_lstat_dev(const char *path, unsigned long long *out) {
    struct stat st;
    if (!path || !out) return -1;
    if (lstat(path, &st) != 0) return -1;
    *out = (unsigned long long)st.st_dev;
    return 0;
}

#endif
