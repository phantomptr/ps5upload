/* Host self-test for unregister_outcome.h (#476): what an uninstall reports. */
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <unistd.h>

#include "register_running.h"
#include "unregister_outcome.h"

static int reply(const unregister_outcome_t *o, char *body, size_t cap) {
    size_t w = 99;
    int r = unregister_reply(o, body, cap, &w);
    if (r >= 0) assert(w == strlen(body));
    else assert(w == 0);
    return r;
}

int main(void) {
    char body[96];
    char toast[160];

    /* A package uninstall Sony accepted and that left nothing behind. */
    unregister_outcome_t done = {.ours = 0, .api_called = 1, .sony_rc = 0, .still_present = 0};
    assert(unregister_verdict(&done) == UNREGISTER_DONE);
    assert(reply(&done, body, sizeof body) == 1);
    assert(strcmp(body, "{\"sony_uninstall_rc\":0,\"still_present\":false}") == 0);
    unregister_toast(&done, "CUSA33878", toast, sizeof toast);
    assert(strcmp(toast, "Uninstalled CUSA33878") == 0);

    /* Our folder registration keeps saying "Unregistered": its source files stay. */
    unregister_outcome_t ours = done;
    ours.ours = 1;
    unregister_toast(&ours, "PPSA01234", toast, sizeof toast);
    assert(strcmp(toast, "Unregistered PPSA01234") == 0);

    /* The reported case: Sony refused. Never an ACK, never "Unregistered". */
    unregister_outcome_t refused = {.ours = 0, .api_called = 1, .sony_rc = 0x80B21B02u,
                                    .still_present = 0};
    assert(unregister_verdict(&refused) == UNREGISTER_REFUSED);
    assert(reply(&refused, body, sizeof body) == 0);
    assert(strcmp(body, "uninstall_refused:0x80B21B02") == 0);
    unregister_toast(&refused, "CUSA33878", toast, sizeof toast);
    assert(strstr(toast, "Unregistered") == NULL && strstr(toast, "0x80B21B02") != NULL);

    /* Sony said 0 but the game is still there: an ACK that says so, no success toast. */
    unregister_outcome_t left = {.ours = 0, .api_called = 1, .sony_rc = 0, .still_present = 1};
    assert(unregister_verdict(&left) == UNREGISTER_STILL_PRESENT);
    assert(reply(&left, body, sizeof body) == 1);
    assert(strcmp(body, "{\"sony_uninstall_rc\":0,\"still_present\":true}") == 0);
    unregister_toast(&left, "CUSA33878", toast, sizeof toast);
    assert(strstr(toast, "Unregistered") == NULL && strstr(toast, "Uninstalled") == NULL);

    /* No uninstall API: fine when our teardown was all there was, an error otherwise. */
    unregister_outcome_t no_api_gone = {.ours = 1, .api_called = 0, .sony_rc = 0, .still_present = 0};
    assert(unregister_verdict(&no_api_gone) == UNREGISTER_DONE);
    unregister_outcome_t no_api_left = {.ours = 0, .api_called = 0, .sony_rc = 0, .still_present = 1};
    assert(unregister_verdict(&no_api_left) == UNREGISTER_UNAVAILABLE);
    assert(reply(&no_api_left, body, sizeof body) == 0);
    assert(strcmp(body, "uninstall_unavailable") == 0);

    /* A reply that does not fit is refused, not truncated. */
    assert(reply(&done, body, 8) == -1);

    /* Review fix: our folder registration whose teardown worked is done even when Sony
     * refused, as long as the title is no longer listed; the code still rides along. */
    unregister_outcome_t ours_refused_gone = {.ours = 1, .api_called = 1,
                                              .sony_rc = 0x80B21B02u, .still_present = 0};
    assert(unregister_verdict(&ours_refused_gone) == UNREGISTER_DONE);
    assert(reply(&ours_refused_gone, body, sizeof body) == 1);
    assert(strcmp(body, "{\"sony_uninstall_rc\":2159155970,\"still_present\":false}") == 0);
    unregister_toast(&ours_refused_gone, "PPSA01234", toast, sizeof toast);
    assert(strcmp(toast, "Unregistered PPSA01234") == 0);
    /* ... but not when the title is really still listed. */
    unregister_outcome_t ours_refused_left = ours_refused_gone;
    ours_refused_left.still_present = 1;
    assert(unregister_verdict(&ours_refused_left) == UNREGISTER_REFUSED);
    assert(reply(&ours_refused_left, body, sizeof body) == 0);
    /* A package refusal stays a refusal even if nothing is listed any more. */
    unregister_outcome_t pkg_refused_gone = ours_refused_gone;
    pkg_refused_gone.ours = 0;
    assert(unregister_verdict(&pkg_refused_gone) == UNREGISTER_REFUSED);

    /* A Sony home tile needs more than removal of our own registration metadata. */
    assert(unregister_tile_confirmed(&done));
    assert(!unregister_tile_confirmed(&ours_refused_gone));
    assert(!unregister_tile_confirmed(&left));
    assert(!unregister_tile_confirmed(&no_api_gone));

    /* Presence follows the engine's installed list. */
    unregister_presence_t p = {0};
    assert(!unregister_still_listed(&p));
    p.appmeta_dir = 1; /* an appmeta folder, with or without subfolders, is listed */
    assert(unregister_still_listed(&p));
    p = (unregister_presence_t){.app_dir = 1, .appdb_known = 1, .appdb_row = 1};
    assert(unregister_still_listed(&p)); /* a pkg install still in app.db */
    /* Our folder registration keeps /user/app/<id>/sce_sys by design: without an app.db row
     * the leftover folder is not a listed title (no false "still present"). */
    p = (unregister_presence_t){.app_dir = 1, .appdb_known = 1, .appdb_row = 0};
    assert(!unregister_still_listed(&p));
    /* app.db unreadable: the engine lists appmeta folders only, so does this. */
    p = (unregister_presence_t){.app_dir = 1, .appdb_known = 0};
    assert(!unregister_still_listed(&p));
    /* An app.db row without an app folder (a shell entry) is not listed either. */
    p = (unregister_presence_t){.appdb_known = 1, .appdb_row = 1};
    assert(!unregister_still_listed(&p));
    /* #879: what is left on the home screen counts. A visible app.db icon row with no folders
     * (the game's folders deleted by hand) is a tile the user still sees: never "gone". Before
     * #879 the helper judged by the PC app's list only and reported this as removed. */
    p = (unregister_presence_t){.appdb_known = 1, .appdb_row = 1, .appdb_icon_visible = 1};
    assert(!unregister_still_listed(&p));
    assert(unregister_still_present(&p));
    assert(!unregister_presence_unverified(&p));
    /* A hidden row (a shell entry) is no tile. */
    p = (unregister_presence_t){.appdb_known = 1, .appdb_row = 1, .appdb_icon_visible = 0};
    assert(!unregister_still_present(&p));
    /* Nothing listed and app.db unreadable: not checked, so not gone. */
    p = (unregister_presence_t){.app_dir = 1, .appdb_known = 0};
    assert(!unregister_still_present(&p));
    assert(unregister_presence_unverified(&p));
    p = (unregister_presence_t){.appmeta_dir = 1, .appdb_known = 0};
    assert(!unregister_presence_unverified(&p)); /* listed: known to be there */

    /* #1319: nothing listed, but the package is still on a drive: not gone, and known to be there
     * even when app.db did not answer. */
    p = (unregister_presence_t){.appdb_known = 1, .package = 1};
    assert(!unregister_still_listed(&p));
    assert(unregister_still_present(&p));
    p = (unregister_presence_t){.package = 1};
    assert(unregister_still_present(&p) && !unregister_presence_unverified(&p));
    {
        /* Judged by it: every title. A folder registration can sit on top of a package install
         * (#1416), and so can a ShadowMount+ one. */
        unregister_outcome_t pkg = {.api_called = 1, .still_present = 1};
        unregister_outcome_t folder = {.ours = 1, .api_called = 1, .still_present = 1};
        unregister_outcome_t image = {.smp = 1, .api_called = 1, .still_present = 1};
        assert(unregister_checks_package(&pkg));
        assert(unregister_checks_package(&folder) && unregister_checks_package(&image));

        /* Sony is asked once more only where that was measured to be needed: registering goes
         * through AppInstallAll on this firmware, app.db still has the title's row, and the
         * package has not been seen going. */
        unregister_watch_t still = {0};
        unregister_watch_look(&still, 50000000000ull, 97656250, 3); /* the look after Sony's call */
        unregister_watch_look(&still, 50000000000ull, 97656250, 3); /* and the ones after it: as it was */
        assert(still.seen && !still.going);
        assert(unregister_ask_again(&folder, 1, 1, 1, 1, &still));
        assert(!unregister_ask_again(&folder, 1, 2, 1, 1, &still)); /* once */
        assert(!unregister_ask_again(&folder, 0, 1, 1, 1, &still)); /* the package is gone */
        assert(!unregister_ask_again(&pkg, 1, 1, 1, 1, &still));    /* never registered by us */
        assert(!unregister_ask_again(&image, 1, 1, 1, 1, &still));  /* ShadowMount+'s: never */
        /* Firmware with the per-title register call (9.60 and the like): nothing was measured
         * there, and a large game takes minutes to go. Before, Sony was asked again on every
         * firmware, three seconds into such a removal. */
        assert(!unregister_ask_again(&folder, 1, 1, 0, 1, &still));
        /* No row left in app.db, or app.db could not be read: nothing for a second call to take. */
        assert(!unregister_ask_again(&folder, 1, 1, 1, 0, &still));
        /* Never looked at, or no way to tell: not asked. */
        {
            unregister_watch_t none = {0};
            assert(!unregister_ask_again(&folder, 1, 1, 1, 1, &none));
            assert(!unregister_ask_again(&folder, 1, 1, 1, 1, NULL));
        }
        /* The package is going: Sony is removing it now, and is left to. */
        {
            unregister_watch_t shrinking = {0};
            unregister_watch_look(&shrinking, 50000000000ull, 97656250, 3);
            unregister_watch_look(&shrinking, 41000000000ull, 97656250, 3); /* the file is shorter */
            assert(shrinking.going && !unregister_ask_again(&folder, 1, 1, 1, 1, &shrinking));
            unregister_watch_look(&shrinking, 41000000000ull, 97656250, 3); /* a look with no change */
            assert(shrinking.going && !unregister_ask_again(&folder, 1, 1, 1, 1, &shrinking)); /* for good */

            unregister_watch_t freeing = {0};
            unregister_watch_look(&freeing, 50000000000ull, 97656250, 3);
            unregister_watch_look(&freeing, 50000000000ull, 60000000, 3); /* same length, fewer blocks */
            assert(freeing.going && !unregister_ask_again(&folder, 1, 1, 1, 1, &freeing));

            unregister_watch_t emptying = {0};
            unregister_watch_look(&emptying, 50000000000ull, 97656250, 5);
            unregister_watch_look(&emptying, 50000000000ull, 97656250, 4); /* a file beside it went */
            assert(emptying.going && !unregister_ask_again(&folder, 1, 1, 1, 1, &emptying));

            /* a folder that could not be read at one look says nothing either way */
            unregister_watch_t unread = {0};
            unregister_watch_look(&unread, 50000000000ull, 97656250, 5);
            unregister_watch_look(&unread, 50000000000ull, 97656250, -1);
            unregister_watch_look(&unread, 50000000000ull, 97656250, 5);
            assert(!unread.going && unregister_ask_again(&folder, 1, 1, 1, 1, &unread));
            /* a file that grew (something else is writing it) is not one that is going */
            unregister_watch_t growing = {0};
            unregister_watch_look(&growing, 1000, 8, 2);
            unregister_watch_look(&growing, 2000, 16, 3);
            assert(!growing.going);
        }
        {
            unregister_outcome_t refused = folder;
            refused.sony_rc = 0x80B21B02u;
            assert(!unregister_ask_again(&refused, 1, 1, 1, 1, &still));
            unregister_outcome_t no_api = folder;
            no_api.api_called = 0;
            assert(!unregister_ask_again(&no_api, 1, 1, 1, 1, &still));
            /* ... and each "no" has its reason, which the helper's log is told once per uninstall */
            assert(unregister_ask_why(&refused, 1, 1, 1, 1, &still) == UNREGISTER_ASK_NOT_TAKEN);
            assert(unregister_ask_why(&no_api, 1, 1, 1, 1, &still) == UNREGISTER_ASK_NOT_TAKEN);
        }
        assert(unregister_verdict(&pkg) == UNREGISTER_STILL_PRESENT);

        /* A ShadowMount+ title whose package Sony left on the drive: the outcome says it is still
         * there, with whose title it is; never "removed". */
        {
            unregister_outcome_t left_image = {.smp = 1, .api_called = 1, .sony_rc = 0, .still_present = 1};
            char big[1400], said[200];
            snprintf(left_image.smp_image, sizeof left_image.smp_image, "%s", "/data/homebrew/DOOM.exfat");
            assert(unregister_verdict(&left_image) == UNREGISTER_STILL_PRESENT);
            assert(reply(&left_image, big, sizeof big) == 1);
            assert(strcmp(big, "{\"sony_uninstall_rc\":0,\"still_present\":true,\"managed_by\":"
                               "\"shadowmount\",\"image\":\"/data/homebrew/DOOM.exfat\"}") == 0);
            unregister_toast(&left_image, "PPSA01234", said, sizeof said);
            assert(strstr(said, "still on the console") != NULL && strstr(said, "Removed") == NULL);
            /* its package counts as the title being there, whatever app.db says */
            p = (unregister_presence_t){.appdb_known = 1, .package = 1};
            assert(unregister_still_present(&p));
        }

        /* The wait: ten seconds of looks as before, twenty while the package is there, never more. */
        assert(unregister_wait_on(&folder, 0, 19, 9500) && !unregister_wait_on(&folder, 0, 20, 10000));
        assert(unregister_wait_on(&pkg, 1, 20, 10000) && unregister_wait_on(&pkg, 1, 39, 19999));
        assert(!unregister_wait_on(&pkg, 1, 5, 20000)); /* looks that were slow themselves */
        assert(!unregister_wait_on(&pkg, 0, 5, 20000));
        /* Gone, unchecked, refused or never asked: nothing to wait for. */
        unregister_outcome_t o = pkg;
        o.still_present = 0;
        assert(!unregister_wait_on(&o, 0, 0, 0));
        o = pkg;
        o.unverified = 1;
        assert(!unregister_wait_on(&o, 0, 0, 0));
        o = pkg;
        o.sony_rc = 0x80B21B02u;
        assert(!unregister_wait_on(&o, 1, 0, 0));
        o = pkg;
        o.api_called = 0;
        assert(!unregister_wait_on(&o, 1, 0, 0));
        assert(unregister_verdict(&o) == UNREGISTER_UNAVAILABLE);
    }

    /* An unchecked result: an ACK that older engines read as "still there", and says why. */
    {
        unregister_outcome_t unchecked = {.api_called = 1, .sony_rc = 0, .still_present = 1,
                                          .unverified = 1};
        assert(unregister_verdict(&unchecked) == UNREGISTER_UNVERIFIED);
        assert(reply(&unchecked, body, sizeof body) == 1);
        assert(strcmp(body, "{\"sony_uninstall_rc\":0,\"still_present\":true,\"unverified\":true}") == 0);
        unregister_toast(&unchecked, "PPSA01234", toast, sizeof toast);
        assert(strstr(toast, "Uninstalled") == NULL && strstr(toast, "could not be checked") != NULL);
    }

    /* #879: who owns /user/app/<id>/mount.lnk. Before #879 every mount.lnk counted as ours, and
     * an uninstall of a ShadowMount+ title took its bind and links away from under it. */
    assert(unregister_tracker_owner(NULL, NULL) == UNREGISTER_TRACKER_NONE);
    /* ShadowMount+ image title: mount.lnk under its mount root, mount_img.lnk the image. */
    assert(unregister_tracker_owner("/mnt/shadowmnt/DOOM_1a2b3c4d", "/data/homebrew/DOOM.exfat") ==
           UNREGISTER_TRACKER_SMP);
    assert(unregister_tracker_owner("/mnt/shadowmnt/pfsc/DOOM_1a2b3c4d/PPSA01234-app", NULL) ==
           UNREGISTER_TRACKER_SMP);
    /* An image link that is not mount.lnk's own text is SMP's too. */
    assert(unregister_tracker_owner("/mnt/elsewhere/DOOM", "/data/homebrew/DOOM.exfat") ==
           UNREGISTER_TRACKER_SMP);
    /* Ours: an image we mounted (both links the same) and a folder (no image link). */
    assert(unregister_tracker_owner("/mnt/ps5upload/DOOM", "/mnt/ps5upload/DOOM") ==
           UNREGISTER_TRACKER_OURS);
    assert(unregister_tracker_owner("/data/homebrew/DOOM", NULL) == UNREGISTER_TRACKER_OURS);
    assert(unregister_tracker_owner("", NULL) == UNREGISTER_TRACKER_OURS); /* unreadable: as before */
    /* A path that only starts with the same letters is not SMP's root. */
    assert(unregister_tracker_owner("/mnt/shadowmnt2/DOOM", NULL) == UNREGISTER_TRACKER_OURS);

    /* #879: unregister takes off a bind at exactly the title's own path, nothing else. */
    assert(unregister_bind_unmountable("/system_ex/app/PPSA01234", "/system_ex/app/PPSA01234",
                                       "nullfs"));
    /* nothing mounted there: statfs names the parent filesystem */
    assert(!unregister_bind_unmountable("/system_ex/app/PPSA01234", "/system_ex", "exfatfs"));
    /* another title's mount, even one whose id starts the same */
    assert(!unregister_bind_unmountable("/system_ex/app/PPSA0123", "/system_ex/app/PPSA01234",
                                        "nullfs"));
    assert(!unregister_bind_unmountable("/system_ex/app/PPSA01234", "/system_ex/app/PPSA0123",
                                        "nullfs"));
    /* Sony's own mount of an installed copy */
    assert(!unregister_bind_unmountable("/system_ex/app/PPSA01234", "/system_ex/app/PPSA01234",
                                        "pfs"));

    /* A ShadowMount+ title: the reply and the toast say it comes back while its image is there. */
    {
        unregister_outcome_t smp = {.api_called = 1, .sony_rc = 0, .still_present = 0, .smp = 1};
        snprintf(smp.smp_image, sizeof smp.smp_image, "%s", "/data/homebrew/DOOM \"II\".exfat");
        char big[1400];
        assert(reply(&smp, big, sizeof big) == 1);
        assert(strcmp(big, "{\"sony_uninstall_rc\":0,\"still_present\":false,\"managed_by\":"
                           "\"shadowmount\",\"image\":\"/data/homebrew/DOOM \\\"II\\\".exfat\"}") == 0);
        unregister_toast(&smp, "PPSA01234", toast, sizeof toast);
        assert(strstr(toast, "ShadowMount+") != NULL && strstr(toast, "Uninstalled") == NULL);
        /* too small for the image: refused, never cut */
        assert(reply(&smp, body, sizeof body) == -1);
    }

    /* The roots are the engine's. */
    assert(sizeof UNREGISTER_APP_ROOTS / sizeof UNREGISTER_APP_ROOTS[0] == 3);
    assert(strcmp(UNREGISTER_APP_ROOTS[0], "/user/app") == 0);
    assert(strcmp(UNREGISTER_APP_ROOTS[1], "/mnt/ext0/user/app") == 0);
    assert(strcmp(UNREGISTER_APP_ROOTS[2], "/mnt/ext1/user/app") == 0);

    /* Review fix: an appmeta folder with a subfolder (changeinfo/) is removed whole, and a
     * symlink inside it is removed without touching what it points at. */
    {
        char root[] = "/tmp/ps5u-unreg-XXXXXX";
        assert(mkdtemp(root) != NULL);
        char meta[256], sub[256], f1[256], f2[256], outside[256], keep[256], link[256];
        snprintf(meta, sizeof meta, "%s/CUSA33878", root);
        snprintf(sub, sizeof sub, "%s/changeinfo", meta);
        snprintf(f1, sizeof f1, "%s/icon0.png", meta);
        snprintf(f2, sizeof f2, "%s/changeinfo.xml", sub);
        snprintf(outside, sizeof outside, "%s/outside", root);
        snprintf(keep, sizeof keep, "%s/keep.txt", outside);
        snprintf(link, sizeof link, "%s/link", meta);
        assert(mkdir(meta, 0755) == 0 && mkdir(sub, 0755) == 0 && mkdir(outside, 0755) == 0);
        FILE *fp;
        assert((fp = fopen(f1, "w")) != NULL); fclose(fp);
        assert((fp = fopen(f2, "w")) != NULL); fclose(fp);
        assert((fp = fopen(keep, "w")) != NULL); fclose(fp);
        assert(symlink(outside, link) == 0);
        unregister_remove_tree(meta, 3);
        struct stat st;
        assert(lstat(meta, &st) != 0);  /* gone, subfolder and link included */
        assert(stat(keep, &st) == 0);   /* the link's target is untouched */
        unlink(keep);
        rmdir(outside);
        rmdir(root);
    }

    /* Registering a title that is running: never its bind off from under it. */
    {
        const char *a = "/data/homebrew/GameA", *b = "/mnt/usb0/homebrew/GameA";
        assert(register_running_verdict(0, a, a, b, 0) == REGISTER_RUN_GO);    /* not running */
        assert(register_running_verdict(1, NULL, "", a, 0) == REGISTER_RUN_GO); /* nothing mounted */
        assert(register_running_verdict(1, a, a, "/data/homebrew/GameA/", 0) == REGISTER_RUN_ALREADY);
        /* the mount table cut the path short: the link still names it */
        assert(register_running_verdict(1, "/data/homebrew/Ga", a, a, 0) == REGISTER_RUN_ALREADY);
        assert(register_running_verdict(1, a, a, b, 0) == REGISTER_RUN_REFUSE);  /* a second copy */
        assert(register_running_verdict(1, a, a, a, 1) == REGISTER_RUN_REFUSE);  /* would write to it */
        assert(register_running_verdict(1, a, "", "", 0) == REGISTER_RUN_REFUSE);
    }

    /* The reasons of the second ask, and the one line the log gets about it: the title's id and
     * what was decided and seen, bounded, and no path. */
    {
        unregister_outcome_t ours = {0};
        unregister_presence_t seen = {0};
        unregister_watch_t still = {0}, going = {0};
        char line[400], small[40];
        int n;
        ours.ours = 1;
        ours.api_called = 1;
        unregister_watch_look(&still, 100, 8, 3);
        unregister_watch_look(&still, 100, 8, 3);
        unregister_watch_look(&going, 100, 8, 3);
        unregister_watch_look(&going, 60, 8, 3);
        assert(unregister_ask_why(&ours, 1, 1, 1, 1, &still) == UNREGISTER_ASK_YES);
        assert(unregister_ask_why(&ours, 0, 1, 1, 1, &still) == UNREGISTER_ASK_GONE);
        assert(unregister_ask_why(&ours, 1, 2, 1, 1, &still) == UNREGISTER_ASK_TWICE);
        assert(unregister_ask_why(&ours, 1, 1, 0, 1, &still) == UNREGISTER_ASK_PER_TITLE);
        assert(unregister_ask_why(&ours, 1, 1, 1, 0, &still) == UNREGISTER_ASK_NO_ROW);
        assert(unregister_ask_why(&ours, 1, 1, 1, 1, NULL) == UNREGISTER_ASK_NOT_WATCHED);
        assert(unregister_ask_why(&ours, 1, 1, 1, 1, &going) == UNREGISTER_ASK_GOING);
        /* the two say the same, whatever is asked */
        for (int bits = 0; bits < 64; bits++) {
            unregister_outcome_t o = {0};
            o.ours = bits & 1;
            o.api_called = (bits >> 1) & 1;
            for (int asked = 1; asked <= 2; asked++) {
                const unregister_watch_t *w = (bits >> 5) & 1 ? &going : &still;
                int pk = (bits >> 2) & 1, ia = (bits >> 3) & 1, row = (bits >> 4) & 1;
                assert(unregister_ask_again(&o, pk, asked, ia, row, w) ==
                       (unregister_ask_why(&o, pk, asked, ia, row, w) == UNREGISTER_ASK_YES));
            }
        }
        for (int why = UNREGISTER_ASK_YES; why <= UNREGISTER_ASK_GOING; why++) {
            const char *t = unregister_ask_text((unregister_ask_t)why);
            assert(t && t[0] && strlen(t) < 120 && !strchr(t, '/'));
        }

        seen.package = 1;
        seen.appdb_known = 1;
        seen.appdb_row = 1;
        n = unregister_ask_line(line, sizeof line, "PPSA01234", 1, UNREGISTER_ASK_PER_TITLE, &seen, 1, 41, 20012);
        assert(n == (int)strlen(line) && n < (int)sizeof line);
        assert(!strcmp(line, "[register] uninstall PPSA01234: second ask not made (this firmware registers with the "
                             "per-title call, where one ask was never measured to leave a package); package still on "
                             "a drive, app.db row there, after 41 looks in 20012 ms"));
        n = unregister_ask_line(line, sizeof line, "PPSA01234", 2, UNREGISTER_ASK_TWICE, &seen, 1, 9, 4100);
        assert(!strcmp(line, "[register] uninstall PPSA01234: second ask made; package still on a drive, app.db row "
                             "there, after 9 looks in 4100 ms"));
        seen.package = 0;
        seen.appdb_row = 0;
        n = unregister_ask_line(line, sizeof line, "PPSA01234", 1, UNREGISTER_ASK_GONE, &seen, 1, 1, 0);
        assert(!strcmp(line, "[register] uninstall PPSA01234: second ask not made (the package was gone); package "
                             "gone, app.db row gone, after 1 look in 0 ms"));
        seen.appdb_known = 0;
        n = unregister_ask_line(line, sizeof line, "PPSA01234", 1, UNREGISTER_ASK_NO_ROW, &seen, 0, 1, 3);
        assert(strstr(line, "package not looked for, app.db row not read"));
        assert(!strchr(line, '/')); /* a title's id, never a path */
        /* cut to its buffer, terminated, and the length it has */
        memset(small, 'x', sizeof small);
        n = unregister_ask_line(small, sizeof small, "PPSA01234", 1, UNREGISTER_ASK_GOING, &seen, 1, 2, 500);
        assert(n == (int)sizeof small - 1 && strlen(small) == sizeof small - 1);
        assert(unregister_ask_line(NULL, 9, "PPSA01234", 1, UNREGISTER_ASK_GOING, &seen, 1, 2, 500) == 0);
        (void)n;
    }

    puts("unregister outcome self-test passed");
    return 0;
}
