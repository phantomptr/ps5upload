import { describe, expect, it } from "vitest";
import type { Volume } from "../api/ps5";
import {
  installDrives,
  installNeedBytes,
  installSpaceFailureText,
  installSpaceWarningText,
  shortInstallDrives,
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
