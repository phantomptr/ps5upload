/* The trust store and the saved shares' key, under every name a console gives them: /data is a
 * nullfs mount of /user/data, so a read of /user/data/ps5upload/ava reaches the same files. */
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "path_policy.h"

static int failed;

/* A caller whose own rules let everything through, like the /user read exception does here. */
static int any_path(const char *p, int unsafe_read) {
    (void)p;
    (void)unsafe_read;
    return 1;
}
static int no_path(const char *p, int unsafe_read) {
    (void)p;
    (void)unsafe_read;
    return 0;
}

static void check(const char *what, const char *p, int got, int want) {
    if (got != want) {
        fprintf(stderr, "FAIL %s(%s) = %d, want %d\n", what, p, got, want);
        failed = 1;
    }
}

int main(void) {
    static const char *const in[] = {
        "/data/ps5upload/ava",
        "/data/ps5upload/ava/identity",
        "/data/ps5upload/ava/peers",
        "/data/ps5upload/ava/events.log",
        "/data/ps5upload/smb/shares.key",
        "/user/data/ps5upload/ava",
        "/user/data/ps5upload/ava/identity",
        "/user/data/ps5upload/smb/shares.key",
        "/USER/Data/ps5upload/AVA/identity",
        "//user/./data/ps5upload/smb",
        "/original_user/data/ps5upload/ava/identity",
        "/original_user/data/ps5upload/smb/daemon.key",
        "/ORIGINAL_USER/data/ps5upload/SMB",
        /* the Tailscale node keys, the shared documents, the PSN sign-in copies */
        "/data/ps5upload/tailnet",
        "/data/ps5upload/tailnet/node.key",
        "/user/data/ps5upload/tailnet/node.key",
        "/data/ps5upload/mesh/v1/doc-state",
        "/data/ps5upload/mesh/v1/doc-consoles",
        "/original_user/data/ps5upload/MESH/v1/doc-backup-01",
        "/data/ps5upload/np-backup/0x00000001.txt",
        "/USER/data/ps5upload/np-backup",
    };
    static const char *const out[] = {
        "/data/ps5upload/avatars/a.png",
        "/data/ps5upload/stderr.log",
        /* the AVA1 logs a bug report reads sit beside the trust store, not in it */
        "/data/ps5upload/ava1_events.log",
        "/data/ps5upload/ava1_events.log.old",
        "/data/ps5upload/ava1_ends.log",
        "/user/data/ps5upload/ava1_events.log",
        "/user/data/ps5upload/pkg_temp/a.pkg",
        "/user/data/ps5upload/smbx",
        "/data/ps5upload/tailnet.log",
        "/data/ps5upload/meshes",
        "/data/ps5upload/np-backups/x",
        "/data/ps5upload/backups/x",
        "/user/app/PPSA00000/eboot.bin",
        "/user/home/1/savedata_prospero/x",
        "/original_user/av_contents/photo/a.jpg",
        "/mnt/ext0/data/ps5upload/ava",
    };
    static const char *const ancestors[] = {
        "/", "/data", "/data/ps5upload", "/user", "/user/data", "/user/data/ps5upload",
        "/original_user", "/original_user/data", "/original_user/data/ps5upload",
    };
    static const char *const elsewhere[] = {
        "/user/app", "/user/home/1", "/user/data/ps5upload/pkg_temp", "/mnt/ext0",
    };
    size_t i;
    for (i = 0; i < sizeof in / sizeof in[0]; i++) {
        check("path_in_protected", in[i], path_in_protected(in[i]), 1);
        check("path_tree_op_refused", in[i], path_tree_op_refused(in[i]), 1);
        check("path_read_allowed", in[i], path_read_allowed(in[i], 1, any_path), 0);
    }
    for (i = 0; i < sizeof out / sizeof out[0]; i++) {
        check("path_in_protected", out[i], path_in_protected(out[i]), 0);
        check("path_tree_op_refused", out[i], path_tree_op_refused(out[i]), 0);
        check("path_read_allowed", out[i], path_read_allowed(out[i], 0, any_path), 1);
        check("path_read_allowed", out[i], path_read_allowed(out[i], 0, no_path), 0);
    }
    for (i = 0; i < sizeof ancestors / sizeof ancestors[0]; i++) {
        check("path_contains_protected", ancestors[i], path_contains_protected(ancestors[i]), 1);
        check("path_tree_op_refused", ancestors[i], path_tree_op_refused(ancestors[i]), 1);
    }
    for (i = 0; i < sizeof elsewhere / sizeof elsewhere[0]; i++) {
        check("path_contains_protected", elsewhere[i], path_contains_protected(elsewhere[i]), 0);
    }
    /* Library care (trash, organize, undo, restore, mount, check): the protected folders AND their
     * ancestors are refused; /data/ps5upload itself passed path_in_protected and could be trashed. */
    for (i = 0; i < sizeof in / sizeof in[0]; i++) check("path_care_ok", in[i], path_care_ok(in[i]), 0);
    for (i = 0; i < sizeof ancestors / sizeof ancestors[0]; i++)
        check("path_care_ok", ancestors[i], path_care_ok(ancestors[i]), 0);
    /* ...and everything else in the helper's own folder (its logs, settings, package library),
     * except an entry below the install staging folder, which care may clear. */
    {
        static const char *const helper_files[] = {
            "/data/ps5upload/installer.log", "/data/ps5upload/stderr.log", "/data/ps5upload/avatars/a.png",
            "/user/data/ps5upload/ava1_events.log", "/original_user/data/ps5upload/library/x",
            "/DATA/PS5UPLOAD/installer.log", "/data/ps5upload/pkg_temp", "/user/data/ps5upload/pkg_temp",
            "/data/ps5upload/pkg_temp/", "/data/ps5upload/pkg_temp/.", "/data/ps5upload/pkg_tempx/a.pkg",
            "/data/ps5upload/pkg_temp/../installer.log",
        };
        static const char *const staging[] = {
            "/data/ps5upload/pkg_temp/a.pkg", "/user/data/ps5upload/pkg_temp/a.pkg",
            "/original_user/data/ps5upload/pkg_temp/queue-3-1700000000.pkg", "/DATA/ps5upload/PKG_TEMP/b.pkg",
            "/data/ps5upload/pkg_temp/sub/c.bin",
        };
        for (i = 0; i < sizeof helper_files / sizeof helper_files[0]; i++)
            check("path_care_ok", helper_files[i], path_care_ok(helper_files[i]), 0);
        for (i = 0; i < sizeof staging / sizeof staging[0]; i++)
            check("path_care_ok", staging[i], path_care_ok(staging[i]), 1);
    }
    for (i = 0; i < sizeof out / sizeof out[0]; i++)
        check("path_care_ok", out[i], path_care_ok(out[i]),
              strstr(out[i], "/data/ps5upload/") == out[i] || strstr(out[i], "/user/data/ps5upload/") == out[i]
                  ? strstr(out[i], "/pkg_temp/") != NULL
                  : 1);
    check("path_care_ok", "relative/x", path_care_ok("relative/x"), 0);
    check("path_care_ok", "/data/ps5upload (in_protected)", path_in_protected("/data/ps5upload"), 0);
    /* A walker from above both folders (a folder size) skips each by every name it can meet on
     * the way: the SMB store and the /user, /original_user names, not only the trust store. */
    {
        char *forms = malloc((size_t)PATH_PROTECTED_FORMS * PATH_MAX);
        int n = forms ? path_protected_all_forms(forms) : 0;
        check("path_protected_all_forms", "(count)", n == PATH_PROTECTED_FORMS, 1);
        for (i = 0; i < sizeof in / sizeof in[0]; i++)
            if (!strstr(in[i], "//") && !strstr(in[i], "/./"))
                check("path_under_any_form", in[i], path_under_any_form(in[i], forms, n), 1);
        for (i = 0; i < sizeof out / sizeof out[0]; i++)
            check("path_under_any_form", out[i], path_under_any_form(out[i], forms, n), 0);
        for (i = 0; i < sizeof ancestors / sizeof ancestors[0]; i++)
            check("path_under_any_form", ancestors[i], path_under_any_form(ancestors[i], forms, n), 0);
        free(forms);
    }
    if (failed) return 1;
    printf("path policy: the protected folders under both names\n");
    return 0;
}
