/* How the previous payload instance ended. SIGKILL cannot be caught, so the
 * only evidence an externally-killed instance leaves is an ownership record
 * it never got to unlink. */
#include "instance_verdict.h"

#include <stdio.h>
#include <string.h>

static int failures = 0;

static void check(int ok, const char *label) {
    printf("  %s %s\n", ok ? "PASS" : "FAIL", label);
    if (!ok) failures++;
}

int main(void) {
    const uint64_t BOOT = 1000000;
    const uint64_t AFTER_BOOT = BOOT + 500;
    const uint64_t BEFORE_BOOT = BOOT - 500;

    /* No record: the previous instance unlinked it on a graceful exit, or
     * this is the first run ever. */
    /* The log before a swap: a running helper isn't called wedged. */
    check(strstr(instance_verdict_first_look(PS5UPLOAD2_PRIOR_WEDGED, "wedged"), "wedged") == NULL, "a running helper is not called wedged");
    check(strcmp(instance_verdict_first_look(PS5UPLOAD2_PRIOR_CLEAN, "clean"), "clean") == 0, "other verdicts keep their name");
    check(instance_verdict_classify(0, 0, BOOT, 0) == PS5UPLOAD2_PRIOR_CLEAN,
          "no record means clean exit");
    check(instance_verdict_classify(0, AFTER_BOOT, BOOT, 1) == PS5UPLOAD2_PRIOR_CLEAN,
          "no record wins over every other input");

    /* The signature we care about: a record from THIS boot whose pid is
     * gone. It died without unlinking — SIGKILL or OOM. */
    check(instance_verdict_classify(1, AFTER_BOOT, BOOT, 0)
              == PS5UPLOAD2_PRIOR_KILLED_EXTERNALLY,
          "record from this boot + pid gone = killed externally");

    /* Still running: wedged, and the reap path deals with it. */
    check(instance_verdict_classify(1, AFTER_BOOT, BOOT, 1)
              == PS5UPLOAD2_PRIOR_WEDGED,
          "record from this boot + pid alive = wedged");

    /* The ownership file lives on persistent /data and survives reboots, so
     * a record predating this boot says nothing about this session. */
    check(instance_verdict_classify(1, BEFORE_BOOT, BOOT, 0)
              == PS5UPLOAD2_PRIOR_STALE,
          "record from a previous boot is stale");
    check(instance_verdict_classify(1, BEFORE_BOOT, BOOT, 1)
              == PS5UPLOAD2_PRIOR_STALE,
          "stale wins over pid-alive");

    /* Unknowable inputs must never be reported as a real verdict. */
    check(instance_verdict_classify(1, 0, BOOT, 0) == PS5UPLOAD2_PRIOR_STALE,
          "old-format record with no start time is stale");
    check(instance_verdict_classify(1, AFTER_BOOT, 0, 0) == PS5UPLOAD2_PRIOR_STALE,
          "unavailable boottime is stale");

    /* Names are the wire contract — snake_case, stable. */
    check(!strcmp(instance_verdict_name(PS5UPLOAD2_PRIOR_CLEAN), "clean"),
          "clean name");
    check(!strcmp(instance_verdict_name(PS5UPLOAD2_PRIOR_KILLED_EXTERNALLY),
                  "killed_externally"),
          "killed_externally name");
    check(!strcmp(instance_verdict_name(PS5UPLOAD2_PRIOR_WEDGED), "wedged"),
          "wedged name");
    check(!strcmp(instance_verdict_name(PS5UPLOAD2_PRIOR_STALE), "stale"),
          "stale name");
    check(!strcmp(instance_verdict_name(PS5UPLOAD2_PRIOR_REPLACED), "replaced"),
          "replaced name");

    /* A live predecessor that hands over cleanly was running, not wedged.
     * Every ordinary relaunch used to read "wedged". */
    check(instance_verdict_after_takeover(PS5UPLOAD2_PRIOR_WEDGED, 1) ==
              PS5UPLOAD2_PRIOR_REPLACED,
          "clean handover of a live predecessor reads as replaced");
    /* One that had to be SIGKILLed really was wedged. */
    check(instance_verdict_after_takeover(PS5UPLOAD2_PRIOR_WEDGED, 0) ==
              PS5UPLOAD2_PRIOR_WEDGED,
          "a predecessor that would not hand over stays wedged");
    /* The refinement only ever touches the live-predecessor case. */
    check(instance_verdict_after_takeover(PS5UPLOAD2_PRIOR_CLEAN, 1) ==
              PS5UPLOAD2_PRIOR_CLEAN,
          "clean is untouched");
    check(instance_verdict_after_takeover(PS5UPLOAD2_PRIOR_KILLED_EXTERNALLY, 1) ==
              PS5UPLOAD2_PRIOR_KILLED_EXTERNALLY,
          "killed_externally is untouched");
    check(instance_verdict_after_takeover(PS5UPLOAD2_PRIOR_STALE, 0) ==
              PS5UPLOAD2_PRIOR_STALE,
          "stale is untouched");

    check(!strcmp(instance_verdict_name((ps5upload2_prior_verdict_t)99),
                  "unknown"),
          "out-of-range verdict has a name");

    /* The reap decision (final review: console, outage 2026-10-03): the kernel's process start time
     * decides, the ownership record's started_at_unix only backs it up. A record with started=0 (an
     * instrumented build) used to leave a live helper running next to the new one. */
    {
        const uint64_t NOW = BOOT + 4000;
        check(instance_reap_decision(1, 0, BOOT, AFTER_BOOT, 1, NOW) == PS5UPLOAD2_REAP_YES,
              "started=0 record + a process that started this boot + our name: reap");
        check(instance_reap_decision(1, AFTER_BOOT, BOOT, 0, 0, NOW) == PS5UPLOAD2_REAP_YES,
              "no kernel start time but a record from this boot: reap (the old rule)");
        check(instance_reap_decision(1, 0, BOOT, 0, 0, NOW) == PS5UPLOAD2_REAP_UNVERIFIABLE,
              "started=0 and no kernel start time: refuse");
        check(instance_reap_decision(1, 0, BOOT, BEFORE_BOOT, 1, NOW) == PS5UPLOAD2_REAP_UNVERIFIABLE,
              "a kernel start before the boot is a misread, not proof: refuse without a record");
        check(instance_reap_decision(1, 0, BOOT, NOW + 100000, 1, NOW) == PS5UPLOAD2_REAP_UNVERIFIABLE,
              "a kernel start in the future is a misread: refuse without a record");
        check(instance_reap_decision(0, AFTER_BOOT, BOOT, AFTER_BOOT, 1, NOW) == PS5UPLOAD2_REAP_NOT_OURS,
              "a name that is not ours is never reaped, whatever the times say");
        check(instance_reap_decision(1, BEFORE_BOOT, BOOT, 0, 0, NOW) == PS5UPLOAD2_REAP_UNVERIFIABLE,
              "a record from a previous boot with no kernel start: refuse");
        check(instance_reap_decision(1, AFTER_BOOT, 0, AFTER_BOOT, 1, NOW) == PS5UPLOAD2_REAP_UNVERIFIABLE,
              "unknown boottime: refuse");
        check(instance_proc_start_plausible(AFTER_BOOT, BOOT, NOW) == 1, "plausible start");
        check(instance_proc_start_plausible(0, BOOT, NOW) == 0, "zero start is not plausible");
    }

    /* #593: a recorded pid listed under the generic "payload.elf" is ours only when its kernel start
     * time and the record's started_at agree; the sweeps only kill copies older than this one. */
    {
        check(instance_record_is_proc(AFTER_BOOT + 3, AFTER_BOOT, 1) == 1,
              "record stamped seconds after the process started: the same process");
        check(instance_record_is_proc(AFTER_BOOT, AFTER_BOOT + 3, 1) == 1, "either order");
        check(instance_record_is_proc(AFTER_BOOT + 600, AFTER_BOOT, 1) == 0,
              "ten minutes apart: a recycled pid (or a clock set between), not proof");
        check(instance_record_is_proc(AFTER_BOOT, AFTER_BOOT, 0) == 0, "unknown kernel start: no");
        check(instance_record_is_proc(0, AFTER_BOOT, 1) == 0, "no record time: no");

        check(instance_sweep_is_older(100, 50, 200, 60) == 1, "started earlier: older");
        check(instance_sweep_is_older(300, 50, 200, 60) == 0, "started later: a newer helper, kept");
        check(instance_sweep_is_older(200, 50, 200, 60) == 1, "same second, lower pid: older");
        check(instance_sweep_is_older(200, 70, 200, 60) == 0, "same second, higher pid: newer");
        check(instance_sweep_is_older(0, 50, 200, 60) == 0, "unknown start: never killed");
        check(instance_sweep_is_older(100, 50, 0, 60) == 0, "our own start unknown: never killed");
    }

    /* The note of a helper exiting from inside a Sony call: it outlives the next helper's start, and
     * whoever would kill that helper waits, up to the ceiling. */
    {
        check(!instance_sony_note_stale(120, 300, 1), "the note's process still runs: the note stays");
        check(instance_sony_note_stale(120, 300, 0), "its process is gone: the note goes");
        check(instance_sony_note_stale(300, 300, 1), "our own recycled pid: the note goes");
        check(instance_sony_note_stale(-1, 300, 0) && instance_sony_note_stale(1, 300, 1), "no usable pid: the note goes");

        check(instance_sony_wait_on(120, 120, 15000, 65000), "past the ordinary grace, named in the note: wait on");
        check(!instance_sony_wait_on(120, 120, 65000, 65000), "at the ceiling: no longer");
        check(!instance_sony_wait_on(121, 120, 0, 65000), "the note names another process: no wait");
        check(!instance_sony_wait_on(-1, 120, 0, 65000) && !instance_sony_wait_on(-1, -1, 0, 65000), "no note: no wait");
    }

    /* A start beside a deaf helper is taken for a start after a wake; nothing else is. */
    {
        check(instance_prior_is_deaf(1, 1, 120, -1), "alive, ours, of this boot, serving nothing: deaf");
        check(instance_prior_is_deaf(1, 1, 120, 90), "an exiting note of another one: still deaf");
        check(!instance_prior_is_deaf(1, 1, 120, 120), "it said it is leaving: an ordinary replacement");
        check(!instance_prior_is_deaf(0, 1, 120, -1), "a record from before this boot: a normal start");
        check(!instance_prior_is_deaf(1, 0, 120, -1), "the pid is somebody else's now: a normal start");
        check(!instance_prior_is_deaf(1, 1, 0, -1), "no record at all: a normal start");
    }

    printf("\ninstance_verdict_selftest: %s\n",
           failures == 0 ? "ALL PASS" : "FAILED");
    return failures == 0 ? 0 : 1;
}
