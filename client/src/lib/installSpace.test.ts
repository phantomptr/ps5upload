import { describe, expect, it } from "vitest";
import type { Volume } from "../api/ps5";
import {
  installDrives,
  installNeedBytes,
  appSizeHintText,
  installSpaceFailureText,
  installSpaceWarningText,
  shortInstallDrives,
  spaceCheckLogLine,
} from "./installSpace";

const GB = 1e9;
const GIB = 1024 ** 3;

function vol(path: string, free: number, extra: Partial<Volume> = {}): Volume {
  return {
    path,
    fs_type: path === "/data" ? "nullfs" : "bfs",
    total_bytes: 2000 * GB,
    free_bytes: free + GIB,
    allocatable_bytes: free,
    writable: true,
    ...extra,
  };
}

// The Pro as the helper reports it (FW 13.60): internal as /data, the M.2 drive, and a plain
// exFAT USB drive.
const pro = [
  vol("/data", 862 * GB),
  vol("/mnt/ext1", 1985 * GB),
  vol("/mnt/usb0", 1989 * GB, { fs_type: "exfatfs" }),
];

describe("installDrives", () => {
  it("takes internal, the M.2 drive and USB extended storage, never a plain USB drive", () => {
    const drives = installDrives([...pro, vol("/mnt/ext0", 50 * GB)]);
    expect(drives.map((d) => [d.path, d.kind])).toEqual([
      ["/data", "internal"],
      ["/mnt/ext1", "m2"],
      ["/mnt/ext0", "usb"],
    ]);
  });

  it("counts internal once, preferring /user", () => {
    const drives = installDrives([vol("/data", 10 * GB), vol("/user", 20 * GB)]);
    expect(drives).toEqual([{ path: "/user", kind: "internal", freeBytes: 20 * GB }]);
  });

  it("skips placeholders and an image mounted over /mnt/ext*", () => {
    expect(
      installDrives([vol("/mnt/ext1", 1, { is_placeholder: true }), vol("/mnt/ext0", 1, { fs_type: "nullfs" })]),
    ).toEqual([]);
  });

  it("falls back to free_bytes on an older helper", () => {
    const old = vol("/mnt/ext1", 0);
    delete old.allocatable_bytes;
    old.free_bytes = 70 * GB;
    expect(installDrives([old])[0].freeBytes).toBe(70 * GB);
  });
});

describe("installNeedBytes", () => {
  it("is 1.2x the package plus 1 GiB", () => {
    expect(installNeedBytes(100 * GB)).toBe(120 * GB + GIB);
    // The reported game: a 216 GB package needs about 260 GB, which players report too.
    expect(installNeedBytes(216 * GB) / GB).toBeCloseTo(260.3, 0);
  });
});

describe("shortInstallDrives", () => {
  const drives = installDrives([vol("/data", 509 * GB), vol("/mnt/ext1", 100 * GB)]);

  it("names the M.2 drive that is short while internal has room (the 0x80B21104 report)", () => {
    expect(shortInstallDrives(drives, 216 * GB).map((d) => d.kind)).toEqual(["m2"]);
  });

  it("is empty when the package fits everywhere, and for an unknown size", () => {
    expect(shortInstallDrives(drives, 50 * GB)).toEqual([]);
    expect(shortInstallDrives(drives, 0)).toEqual([]);
    expect(shortInstallDrives(drives, Number.NaN)).toEqual([]);
  });

  it("charges a copy staged on internal to internal only", () => {
    // 80 GB package: needs 97 GB anywhere; internal also holds the 80 GB copy first.
    const d = installDrives([vol("/data", 150 * GB), vol("/mnt/ext1", 150 * GB)]);
    expect(shortInstallDrives(d, 80 * GB)).toEqual([]);
    expect(shortInstallDrives(d, 80 * GB, 80 * GB).map((x) => x.kind)).toEqual(["internal"]);
  });
});

describe("installSpaceWarningText", () => {
  it("is null when nothing is short", () => {
    expect(installSpaceWarningText("Game", installDrives(pro), 50 * GB)).toBeNull();
  });

  it("names the short drive and the PS5 setting when another drive has room", () => {
    const w = installSpaceWarningText(
      "Big Game",
      installDrives([vol("/data", 509 * GB), vol("/mnt/ext1", 100 * GB)]),
      216 * GB,
    );
    expect(w).toMatch(/^Big Game needs about 242 GiB free on the drive your PS5 installs games to\./);
    expect(w).toMatch(/Not enough on: M\.2 drive \(93\.\d+ GiB free\)\./);
    expect(w).toMatch(/Settings › Storage › Installation location/);
    expect(w).not.toMatch(/Internal storage/);
  });

  it("says no drive has room when every drive is short", () => {
    const w = installSpaceWarningText(
      "Big Game",
      installDrives([vol("/data", 100 * GB), vol("/mnt/ext1", 100 * GB)]),
      216 * GB,
    );
    expect(w).toMatch(/no drive has that much: Internal storage \(.+\), M\.2 drive \(.+\)\./);
  });
});

describe("installSpaceFailureText", () => {
  const drives = installDrives([vol("/data", 509 * GB), vol("/mnt/ext1", 100 * GB)]);

  it("explains 0x80B21104 and Sony's NOSPACE as space when a drive is short", () => {
    expect(installSpaceFailureText(0x80b21104, drives, 216 * GB)).toMatch(
      /^The PS5 would not install this package \(0x80B21104\), most likely for lack of space/,
    );
    expect(installSpaceFailureText(0x80a30002, drives, 216 * GB)).toMatch(/\(0x80A30002\)/);
  });

  it("says nothing when the drives have room, or for another code", () => {
    expect(installSpaceFailureText(0x80b21104, drives, 50 * GB)).toBeNull();
    expect(installSpaceFailureText(0x80b2116f, drives, 216 * GB)).toBeNull();
  });
});

// #1050: a 286 GB game the PS5 refused with 0x80B22410 (and "not enough storage space" on its own
// screen) while internal storage had 340 GB free and the M.2 drive 5.8 GB. Its param.json declared
// appSizeInGib 320 (343.6 GB).
describe("#1050: a source that is gone, a full drive, and the game's declared size", () => {
  const drives = installDrives([vol("/user", 340 * GB), vol("/mnt/ext1", 5.8 * GB)]);
  const pkg = 221.6 * GB;

  it("names the short drive for 0x80B22410", () => {
    const t = installSpaceFailureText(0x80b22410, drives, pkg);
    expect(t).toMatch(/^The PS5 would not install this package \(0x80B22410\), most likely for lack of space/);
    expect(t).toMatch(/Settings › Storage › Installation location/);
    expect(t).toMatch(/Not enough on: M\.2 drive \(.+\)\./);
    expect(t).not.toMatch(/Internal storage/);
  });

  it("doesn't speak of lack of space when no drive is short, or the size is unknown", () => {
    const roomy = installDrives([vol("/user", 900 * GB)]);
    for (const t of [installSpaceFailureText(0x80b22410, roomy, pkg), installSpaceFailureText(0x80b22410, [], 0)]) {
      expect(t).toMatch(/^The PS5 ended this install \(0x80B22410\)\. Most likely it could no longer get the package/);
      expect(t).not.toMatch(/Not enough on|lack of space/);
    }
  });

  it("notes a declared size larger than a drive's free space", () => {
    const t = appSizeHintText("GTA", drives, 320);
    expect(t).toMatch(/^GTA asks the PS5 for up to 320 GiB; the PS5 may refuse it with less free space than that/);
    expect(t).toMatch(/Less than that on: Internal storage \(.+\), M\.2 drive \(.+\)\.$/);
  });

  it("says nothing when every drive has the declared size free, or none is declared", () => {
    const roomy = installDrives([vol("/user", 900 * GB)]);
    expect(appSizeHintText("GTA", roomy, 320)).toBeNull();
    expect(appSizeHintText("GTA", drives, undefined)).toBeNull();
    expect(appSizeHintText("GTA", drives, 0)).toBeNull();
  });

  it("logs the figures, the prompt's answer and the hint", () => {
    const line = spaceCheckLogLine("GTA", pkg, drives, 320, "install_anyway", true);
    expect(line).toContain(`pkg=${pkg}`);
    expect(line).toContain("app_size_gib=320");
    expect(line).toContain(`internal /user usable=${340 * GB}`);
    expect(line).toContain("m2 /mnt/ext1");
    expect(line).toContain("space prompt install_anyway; app size hint shown");
    expect(spaceCheckLogLine("GTA", 0, null, undefined, "not_shown", false)).toContain(
      "pkg=? estimate=? app_size_gib=? drives: unreadable; space prompt not_shown; app size hint not shown",
    );
  });
});
