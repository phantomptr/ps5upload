import { describe, expect, it } from "vitest";

import { newestBackup, readUsbDates, usbDateOf } from "./usbBackupDates";
import { stampMs } from "./backupStatus";

describe("a save backed up to the USB drive", () => {
  const stamp = "2026-12-01_101500";
  const at = stampMs(stamp)!;

  it("counts as backed up, and says USB when that is the newest", () => {
    expect(newestBackup(null, undefined)).toBeNull();
    expect(newestBackup(null, at)).toEqual({ at, usb: true });
    expect(newestBackup(stamp, at + 1000)).toEqual({ at: at + 1000, usb: true });
    expect(newestBackup(stamp, at - 1000)).toEqual({ at, usb: false });
    expect(newestBackup(stamp, undefined)).toEqual({ at, usb: false });
  });

  it("is kept per console, game and user, and a damaged record is no record", () => {
    const dates = readUsbDates(`{"192.168.1.5|PPSA01234:10000000":${at},"x":"y"}`);
    expect(usbDateOf(dates, "192.168.1.5", "ppsa01234", 0x10000000)).toBe(at);
    expect(usbDateOf(dates, "192.168.1.6", "PPSA01234", 0x10000000)).toBeUndefined();
    expect(readUsbDates("[1]")).toEqual({});
    expect(readUsbDates("{oops")).toEqual({});
  });
});
