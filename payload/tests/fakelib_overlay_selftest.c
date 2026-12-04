#include <stdio.h>
#include <string.h>
#include "../include/fakelib_overlay_paths.h"

static int failures;
#define CHECK(x) do { if (!(x)) { fprintf(stderr, "FAIL line %d: %s\n", __LINE__, #x); failures++; } } while (0)

int main(void) {
    char title[10];
    CHECK(fakelib_overlay_title_from_sandbox("PPSA25411_000", title, sizeof(title)) == 1);
    CHECK(strcmp(title, "PPSA25411") == 0);
    CHECK(fakelib_overlay_title_from_sandbox("CUSA00900_017", title, sizeof(title)) == 1);
    CHECK(fakelib_overlay_title_from_sandbox("NPXS40087_000", title, sizeof(title)) == 0);
    CHECK(fakelib_overlay_title_from_sandbox("PPSA25411_00", title, sizeof(title)) == 0);

    CHECK(fakelib_overlay_target_matches(
        "/mnt/sandbox/PPSA25411_003/abc/common/lib", "unionfs",
        "/mnt/sandbox/PPSA25411_003/abc/common/lib") == 1);
    CHECK(fakelib_overlay_target_matches(
        "/mnt/sandbox/PPSA25411_003/abc/common/lib", "ufs",
        "/mnt/sandbox/PPSA25411_003/abc/common/lib") == 0);
    CHECK(fakelib_overlay_target_matches(
        "/mnt/sandbox/PPSA25411_003/other/common/lib", "unionfs",
        "/mnt/sandbox/PPSA25411_003/abc/common/lib") == 0);

    CHECK(fakelib_overlay_run_dir_ok("abc123") == 1);
    CHECK(fakelib_overlay_run_dir_ok("app0") == 0);
    CHECK(fakelib_overlay_run_dir_ok("../escape") == 0);
    CHECK(fakelib_overlay_run_dir_ok("common/lib") == 0);

    /* #1018: ShadowMount+ with game libraries off. The reporter's version 2 config, as written. */
    CHECK(fakelib_overlay_smp_fakelib_off(
        "\n[config]\nversion = 2\n\n[general]\nquiet_mode = on\ndebug = on\n\n[emulators]\n"
        "update_enabled = on\nauto_update_ampr = on\n\n[fakelib]\ndefault_mode = disabled\n\n"
        "[library]\nremove_missing = off\n") == 1);
    CHECK(fakelib_overlay_smp_fakelib_off("[fakelib]\r\n  default_mode=OFF  \r\n") == 1);
    CHECK(fakelib_overlay_smp_fakelib_off("[ fakelib ]\ndefault_mode = disabled\n") == 1);
    /* Its default, and an empty config (the Pro's): libraries on, the helper may mount. */
    CHECK(fakelib_overlay_smp_fakelib_off("[fakelib]\ndefault_mode = full\n") == 0);
    CHECK(fakelib_overlay_smp_fakelib_off("\n[config]\nversion = 2\n") == 0);
    CHECK(fakelib_overlay_smp_fakelib_off("") == 0);
    CHECK(fakelib_overlay_smp_fakelib_off(NULL) == 0);
    /* default_mode in another section is someone else's setting. */
    CHECK(fakelib_overlay_smp_fakelib_off("[emulators]\ndefault_mode = disabled\n") == 0);
    /* Comments (the version 1 template ships every line commented out). */
    CHECK(fakelib_overlay_smp_fakelib_off("# backport_fakelib=0\n; backport_fakelib=0\n") == 0);
    CHECK(fakelib_overlay_smp_fakelib_off("[fakelib]\n# default_mode = disabled\n") == 0);
    /* Version 1: a flat key. */
    CHECK(fakelib_overlay_smp_fakelib_off("debug=1\nbackport_fakelib=0\n") == 1);
    CHECK(fakelib_overlay_smp_fakelib_off("backport_fakelib = no") == 1);
    CHECK(fakelib_overlay_smp_fakelib_off("backport_fakelib=1\n") == 0);
    /* A longer key with the same start is not it. */
    CHECK(fakelib_overlay_smp_fakelib_off("backport_fakelib_x=0\n") == 0);
    /* The last setting wins. */
    CHECK(fakelib_overlay_smp_fakelib_off("backport_fakelib=0\nbackport_fakelib=1\n") == 0);

    /* #1064: the per-game "leave its fakelib alone" list. */
    CHECK(fakelib_overlay_title_listed("PPSA38500\n", "PPSA38500") == 1);
    CHECK(fakelib_overlay_title_listed("CUSA00900\r\n  ppsa38500 \t\r\n", "PPSA38500") == 1);
    CHECK(fakelib_overlay_title_listed("PPSA38500 # crashed on load", "PPSA38500") == 1);
    CHECK(fakelib_overlay_title_listed("# PPSA38500\n", "PPSA38500") == 0);
    CHECK(fakelib_overlay_title_listed("PPSA385001\nPPSA3850\n", "PPSA38500") == 0);
    CHECK(fakelib_overlay_title_listed("XPPSA38500\n", "PPSA38500") == 0);
    CHECK(fakelib_overlay_title_listed("", "PPSA38500") == 0);
    CHECK(fakelib_overlay_title_listed(NULL, "PPSA38500") == 0);
    CHECK(fakelib_overlay_title_listed("PPSA38500\n", "") == 0);
    CHECK(fakelib_overlay_title_listed("\n\n", "") == 0);

    /* #1064: the three-way choice. Neither list: the default. Off wins over on. */
    CHECK(fakelib_overlay_choice(NULL, NULL, "PPSA38500") == FAKELIB_CHOICE_DEFAULT);
    CHECK(fakelib_overlay_choice("CUSA00900\n", "CUSA00900\n", "PPSA38500") == FAKELIB_CHOICE_DEFAULT);
    CHECK(fakelib_overlay_choice("PPSA38500\n", NULL, "PPSA38500") == FAKELIB_CHOICE_OFF);
    CHECK(fakelib_overlay_choice(NULL, "ppsa38500\n", "PPSA38500") == FAKELIB_CHOICE_ON);
    CHECK(fakelib_overlay_choice("", "PPSA38500\n", "PPSA38500") == FAKELIB_CHOICE_ON);
    CHECK(fakelib_overlay_choice("PPSA38500\n", "PPSA38500\n", "PPSA38500") == FAKELIB_CHOICE_OFF);
    CHECK(fakelib_overlay_choice("# PPSA38500\n", "# PPSA38500\n", "PPSA38500") == FAKELIB_CHOICE_DEFAULT);
    CHECK(strcmp(fakelib_overlay_choice_text(FAKELIB_CHOICE_DEFAULT), "used (default)") == 0);
    CHECK(strcmp(fakelib_overlay_choice_text(FAKELIB_CHOICE_OFF), "off for this game") == 0);
    CHECK(strcmp(fakelib_overlay_choice_text(FAKELIB_CHOICE_ON), "on for this game") == 0);

    /* #1064: the crash list keeps every other line as it is. */
    char out[128];
    CHECK(fakelib_overlay_list_without("CUSA00900 # 1700000000\nPPSA38500 # 1764000000\n# note\n",
                                       "PPSA38500", out, sizeof out) == 30);
    CHECK(strcmp(out, "CUSA00900 # 1700000000\n# note\n") == 0);
    CHECK(fakelib_overlay_list_without("ppsa38500 # 1\r\nCUSA00900", "PPSA38500", out, sizeof out) == 9);
    CHECK(strcmp(out, "CUSA00900") == 0);
    CHECK(fakelib_overlay_list_without("PPSA385001 # 1\n", "PPSA38500", out, sizeof out) == 15);
    CHECK(fakelib_overlay_list_without("PPSA38500\n", "PPSA38500", out, sizeof out) == 0);
    CHECK(out[0] == '\0');
    CHECK(fakelib_overlay_list_without(NULL, "PPSA38500", out, sizeof out) == 0);
    CHECK(fakelib_overlay_list_without("CUSA00900\n", "PPSA38500", out, 5) == -1);
    CHECK(fakelib_overlay_list_without("CUSA00900\n", "PPSA38500", out, 11) == 10);
    CHECK(fakelib_overlay_list_without("CUSA00900\n", "PPSA38500", out, 10) == -1);
    CHECK(fakelib_overlay_list_without("CUSA00900\n", "PPSA38500", NULL, 10) == -1);
    /* A long comment on the game's line still takes the line out. */
    CHECK(fakelib_overlay_list_without(
              "PPSA38500 # a note that runs on well past sixty-four characters, as a person may write\nX\n",
              "PPSA38500", out, sizeof out) == 2);

    /* #1064: which ends are crashes (recorded for the app's suggestion). */
    CHECK(fakelib_overlay_exit_is_crash(11) == 1);
    CHECK(fakelib_overlay_exit_is_crash(6 | 0x80) == 1);
    CHECK(fakelib_overlay_exit_is_crash(4) == 1);
    CHECK(fakelib_overlay_exit_is_crash(9) == 0);
    CHECK(fakelib_overlay_exit_is_crash(15) == 0);
    CHECK(fakelib_overlay_exit_is_crash(0) == 0);
    CHECK(fakelib_overlay_exit_is_crash(11 << 8) == 0); /* exit code 11, not signal 11 */
    CHECK(fakelib_overlay_exit_is_crash(-1) == 0);

    /* #1064: how a game ended, as the log says it. */
    char why[64];
    fakelib_overlay_exit_text(11, why, sizeof why); /* the report's SIGSEGV */
    CHECK(strcmp(why, "signal 11 (SIGSEGV, a crash)") == 0);
    fakelib_overlay_exit_text(9, why, sizeof why);
    CHECK(strcmp(why, "signal 9 (SIGKILL)") == 0);
    fakelib_overlay_exit_text(6 | 0x80, why, sizeof why); /* the core-dumped bit is not the signal */
    CHECK(strcmp(why, "signal 6 (SIGABRT, a crash)") == 0);
    fakelib_overlay_exit_text(0, why, sizeof why);
    CHECK(strcmp(why, "exit code 0") == 0);
    fakelib_overlay_exit_text(3 << 8, why, sizeof why);
    CHECK(strcmp(why, "exit code 3") == 0);
    fakelib_overlay_exit_text(30, why, sizeof why);
    CHECK(strcmp(why, "signal 30") == 0);
    fakelib_overlay_exit_text(-1, why, sizeof why);
    CHECK(strcmp(why, "status 0xffffffffffffffff") == 0);
    fakelib_overlay_exit_text(11, why, 8); /* cut short, still a string */
    CHECK(strlen(why) == 7);
    fakelib_overlay_exit_text(11, NULL, 8);

    printf("fakelib_overlay_selftest: %s\n", failures ? "FAILED" : "ALL PASS");
    return failures ? 1 : 0;
}
