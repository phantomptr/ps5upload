import { describe, expect, it } from "vitest";

import { aboveDecryptLimit, canDumpToComputer, dumpDrives, dumpSwitchedOff, firstLocalRoot, isDumpable } from "./DumpThisGame";
import { dumpErrorKey, dumpKeptIn } from "../../state/appDump";

describe("dumping from the game page", () => {
  it("offers USB and extended storage before the internal drive, and nothing else", () => {
    const v = (path: string, total_bytes = 1) =>
      ({ path, total_bytes, free_bytes: 1, fs_type: "exfatfs" }) as Parameters<
        typeof dumpDrives
      >[0][number];
    expect(
      dumpDrives([
        v("/data"),
        v("/mnt/ext0"),
        v("/system"),
        v("/mnt/usb1"),
        v("/mnt/usb0", 0),
      ]).map((d) => d.path),
    ).toEqual(["/mnt/usb1", "/mnt/ext0", "/data"]);
  });

  it("dumps games, not system apps", () => {
    expect(isDumpable({ system: false })).toBe(true);
    expect(isDumpable({ system: true })).toBe(false);
  });

  it("knows the firmware the helper no longer decrypts on", () => {
    expect(aboveDecryptLimit("13.60")).toBe(false);
    expect(aboveDecryptLimit("9.60")).toBe(false);
    expect(aboveDecryptLimit("14.00")).toBe(true);
    expect(aboveDecryptLimit("14.23")).toBe(true);
    expect(aboveDecryptLimit("14.40")).toBe(true);
    expect(aboveDecryptLimit("14.42")).toBe(true);
    expect(aboveDecryptLimit(null)).toBe(false);
  });

  // #1263
  it("dumps PS5 games to the computer, PS4 ones only on the PS5", () => {
    expect(canDumpToComputer("PPSA01234")).toBe(true);
    expect(canDumpToComputer("cusa00900")).toBe(false);
  });

  it("starts a dump to the computer in its first Collection folder there", () => {
    expect(firstLocalRoot(["remote://nas-1/games", "/Users/a/Games", "/Volumes/b"])).toBe("/Users/a/Games");
    expect(firstLocalRoot(["remote://nas-1/games"])).toBe("");
    expect(firstLocalRoot([])).toBe("");
  });

  it("says what to do when the PS5's helper is too old or the game is a PS4 one", () => {
    expect(dumpErrorKey("dump_helper_too_old: x").key).toBe("dump_err_helper_old");
    expect(dumpErrorKey("dump_lite_ps5_only").key).toBe("dump_err_ps5_only");
    expect(dumpErrorKey("dump_exists: /x is already there").key).toBe("dump_err_exists");
    expect(dumpErrorKey("dump_no_space: the game needs").key).toBe("dump_err_space");
  });

  it("says where the part of a cut-off dump is that the next try goes on with", () => {
    const e = "dump_kept[D:\\dump\\.PPSA01547-app.ps5upload-dump]: console_gone: dump_io_failed: copying /x";
    expect(dumpKeptIn(e)).toBe("D:\\dump\\.PPSA01547-app.ps5upload-dump");
    expect(dumpKeptIn("dump_kept[/a [b]/.X]: job_lost: y")).toBe("/a [b]/.X");
    expect(dumpErrorKey(e).key).toBe("dump_err_gone");
    expect(dumpKeptIn("dump_no_space: x")).toBeNull();
    expect(dumpKeptIn(undefined)).toBeNull();
  });

  it("says that the PS5 went off, not what the app met afterwards", () => {
    expect(dumpErrorKey("payload rejected APP_DUMP: job_lost").key).toBe("dump_err_lost");
    expect(dumpErrorKey("job_lost: dump_io_failed: copying /x: No such file or directory").key).toBe("dump_err_lost");
    expect(dumpErrorKey("console_gone: dump_io_failed: no durable progress for 600s; giving up").key).toBe("dump_err_gone");
  });

  it("warns before a dump on the firmware where PS5s switched off", () => {
    for (const fw of ["14.40", "14.42", "15.00"]) expect(dumpSwitchedOff(fw), fw).toBe(true);
    for (const fw of ["13.60", "14.00", "14.23", "9.60", null]) expect(dumpSwitchedOff(fw), String(fw)).toBe(false);
  });
});
