/* Host self-test for folder_rebind.h (#1084): which registered folder games the helper binds again
 * after it starts, and how it reads the mount.lnk list. */
#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "folder_rebind.h"

void folder_rebind_start(void) {}

static int lnk(const char *text, char *out, size_t cap) {
    return folder_rebind_lnk_path(text, strlen(text), out, cap);
}

static folder_rebind_facts_t base(void) {
    folder_rebind_facts_t f;
    memset(&f, 0, sizeof f);
    f.title_id = "PPSA02633";
    f.lnk = "/data/homebrew/PPSA02633";
    f.tile_id = "PSUP00001";
    f.source_ready = 1;
    return f;
}

int main(void) {
    char out[64];

    /* mount.lnk: what register writes, and what older helpers or a hand edit can leave. */
    assert(lnk("/data/homebrew/PPSA02633", out, sizeof out) == 1);
    assert(strcmp(out, "/data/homebrew/PPSA02633") == 0);
    assert(lnk("/mnt/ext1/homebrew/PPSA08832\n", out, sizeof out) == 1);
    assert(strcmp(out, "/mnt/ext1/homebrew/PPSA08832") == 0);
    assert(lnk("/data/homebrew/My Game/\r\n", out, sizeof out) == 1);
    assert(strcmp(out, "/data/homebrew/My Game") == 0);
    assert(lnk("/data/homebrew/a..b", out, sizeof out) == 1); /* a name, not a ".." component */
    assert(lnk("/data/.hidden/x", out, sizeof out) == 1);
    assert(lnk("/", out, sizeof out) == 1 && strcmp(out, "/") == 0);
    /* Refused: empty, relative, "..", too long for the buffer. */
    assert(lnk("", out, sizeof out) == 0 && out[0] == '\0');
    assert(lnk("\n/data/x", out, sizeof out) == 0);
    assert(lnk("data/homebrew/x", out, sizeof out) == 0);
    assert(lnk("/data/../system/x", out, sizeof out) == 0 && out[0] == '\0');
    assert(lnk("/data/homebrew/..", out, sizeof out) == 0);
    assert(lnk("/data/homebrew/0123456789012345678901234567890123456789012345678901234567890", out,
               sizeof out) == 0);
    assert(folder_rebind_lnk_path(NULL, 0, out, sizeof out) == 0);
    /* Only the bytes read count. */
    assert(folder_rebind_lnk_path("/data/abcdef", 7, out, sizeof out) == 1 && strcmp(out, "/data/a") == 0);

    /* The reported case: ours, not attached, folder there, nothing else mounts it -> bind again. */
    folder_rebind_facts_t f = base();
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_DO);
    /* A USB / M.2 folder the same way. */
    f.lnk = "/mnt/ext1/homebrew/PPSA08832";
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_DO);
    /* Attached already: nothing to do (also the console's own mount there). */
    f = base();
    f.attached = 1;
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_ATTACHED);
    /* A mount payload runs: it attaches the folder at launch, and ShadowMount+ releases ours. */
    f = base();
    f.mounter_running = 1;
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_MOUNTER);
    /* The folder is not there (a drive not mounted yet): wait, keep the entry. */
    f = base();
    f.source_ready = 0;
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_NO_SOURCE);
    f.source_ready = 1;
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_DO);
    /* Failing binds stop after the limit, until the next start. */
    f.failures = FOLDER_REBIND_MAX_FAILURES - 1;
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_DO);
    f.failures = FOLDER_REBIND_MAX_FAILURES;
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_GAVE_UP);
    /* A folder that is gone does not count as a failure either way: it waits. */
    f.source_ready = 0;
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_NO_SOURCE);
    /* No tracker: not ours (a package install). */
    f = base();
    f.lnk = NULL;
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_NOT_OURS);
    f.lnk = "";
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_NOT_OURS);
    /* ShadowMount+'s disk image titles: under its mount root, or a mount_img.lnk naming the image. */
    f = base();
    f.lnk = "/mnt/shadowmnt/PPSA21564_1a2b3c4d";
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_NOT_OURS);
    f.lnk = "/mnt/shadowmnt";
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_NOT_OURS);
    f.lnk = "/mnt/shadowmntx/PPSA1"; /* only that root */
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_DO);
    f.lnk = "/data/homebrew/PPSA02633";
    f.img = "/data/homebrew/PPSA02633.exfat";
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_NOT_OURS);
    /* Ours from an image the app mounted: mount_img.lnk says the same path. */
    f.lnk = "/mnt/ps5upload/game/PPSA02633";
    f.img = "/mnt/ps5upload/game/PPSA02633";
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_DO);
    f.source_ready = 0; /* the image is not mounted after a restart: waits for it */
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_NO_SOURCE);
    /* The tile is webui_tile.c's, even with an old mount.lnk. */
    f = base();
    f.title_id = "PSUP00001";
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_TILE);

    /* Mount payloads by process name. */
    assert(folder_rebind_is_mounter_process("shadowmountplus.elf"));
    assert(folder_rebind_is_mounter_process("ShadowMountPlus"));
    assert(folder_rebind_is_mounter_process("kraken-mount.elf"));
    assert(folder_rebind_is_mounter_process("KrakenMount"));
    assert(folder_rebind_is_mounter_process("hyperhen_automount.elf"));
    assert(folder_rebind_is_mounter_process("hyperhen_mount"));
    assert(!folder_rebind_is_mounter_process("hyperhen_mount_helper"));
    assert(!folder_rebind_is_mounter_process("ps5upload.elf"));
    assert(!folder_rebind_is_mounter_process("kstuff.elf"));
    assert(!folder_rebind_is_mounter_process(""));
    assert(!folder_rebind_is_mounter_process(NULL));

    /* Kraken Mount sent through a loader is listed as "payload.elf" (#1184): not by name... */
    assert(!folder_rebind_is_mounter_process("payload.elf"));
    /* ...but by its folder plus its API port. Either alone is not enough: the folder stays after it
     * is gone, and another payload may hold the port. */
    assert(folder_rebind_kraken_running(1, 1));
    assert(!folder_rebind_kraken_running(1, 0));
    assert(!folder_rebind_kraken_running(0, 1));
    assert(!folder_rebind_kraken_running(0, 0));
    /* Found that way it is a mounter like any other: every title left alone, nothing bound. */
    f = base();
    f.mounter_running = folder_rebind_kraken_running(1, 1);
    assert(folder_rebind_decide(&f) == FOLDER_REBIND_MOUNTER);

    /* The pass: the setting off binds and unbinds nothing, whatever else is true. */
    for (int first = 0; first <= 1; first++)
        for (int kd = 0; kd <= 1; kd++)
            for (int kp = 0; kp <= 1; kp++)
                assert(folder_rebind_pass_plan(0, first, kd, kp) == FOLDER_REBIND_PASS_OFF);
    /* On (the default): as before, unless Kraken Mount is on the console but not up at the first
     * pass after a start: that pass waits (the helper's loop lets it wait once). */
    assert(folder_rebind_pass_plan(1, 1, 0, 0) == FOLDER_REBIND_PASS_RUN);
    assert(folder_rebind_pass_plan(1, 1, 1, 0) == FOLDER_REBIND_PASS_WAIT);
    assert(folder_rebind_pass_plan(1, 1, 1, 1) == FOLDER_REBIND_PASS_RUN); /* runs, finds the mounter */
    assert(folder_rebind_pass_plan(1, 0, 1, 0) == FOLDER_REBIND_PASS_RUN);
    assert(folder_rebind_pass_plan(1, 0, 0, 0) == FOLDER_REBIND_PASS_RUN);

    /* Logged: a change, and every bind; a quiet minute-by-minute pass otherwise. */
    assert(folder_rebind_worth_logging(FOLDER_REBIND_NOT_OURS, FOLDER_REBIND_NO_SOURCE));
    assert(!folder_rebind_worth_logging(FOLDER_REBIND_NO_SOURCE, FOLDER_REBIND_NO_SOURCE));
    assert(!folder_rebind_worth_logging(FOLDER_REBIND_ATTACHED, FOLDER_REBIND_ATTACHED));
    assert(folder_rebind_worth_logging(FOLDER_REBIND_FAILED, FOLDER_REBIND_FAILED));
    assert(folder_rebind_worth_logging(FOLDER_REBIND_DONE, FOLDER_REBIND_DONE));
    for (int a = FOLDER_REBIND_NOT_OURS; a <= FOLDER_REBIND_FAILED; a++)
        assert(strcmp(folder_rebind_action_name((folder_rebind_action_t)a), "unknown") != 0);

    printf("folder_rebind selftest: ok\n");
    return 0;
}
