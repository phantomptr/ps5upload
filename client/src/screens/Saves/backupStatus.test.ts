import { describe, expect, it } from "vitest";
import {
  backupAgo,
  backupKey,
  nowStepText,
  roundFoundNothingNew,
  shareCheckedNothingNew,
  stampMs,
} from "./backupStatus";

describe("Back up now's step (#1039)", () => {
  const tr = (_k: string, vars: Record<string, string> | undefined, fallback: string) =>
    fallback.replace(/\{(\w+)\}/g, (_m, n: string) => vars?.[n] ?? "");
  const label = (p: string) => (p.startsWith("/mnt/usb") ? `USB drive (${p})` : `M.2 drive (${p})`);
  it("says what the button still waits for", () => {
    expect(nowStepText({ step: "saving" }, tr, label)).toBe("Backing up from the PS5…");
    expect(nowStepText({ step: "copying", drive: "/mnt/usb0" }, tr, label)).toBe(
      "Copying the backup to the PS5's USB drive (/mnt/usb0)…",
    );
    expect(nowStepText({ step: "checking", drive: "/mnt/ext0" }, tr, label)).toBe(
      "Checking the copy on the PS5's M.2 drive (/mnt/ext0)…",
    );
  });
  it("says nothing it can't say right", () => {
    expect(nowStepText(undefined, tr, label)).toBeNull();
    expect(nowStepText({ step: "copying" }, tr, label)).toBeNull();
    expect(nowStepText({ step: "tidying", drive: "/mnt/usb0" }, tr, label)).toBeNull();
  });
});

describe("Backed up … line", () => {
  const now = Date.UTC(2026, 10, 1, 12, 0, 0);
  it("reads a backup stamp as UTC, its tag ignored", () => {
    expect(stampMs("2026-11-01_100000")).toBe(Date.UTC(2026, 10, 1, 10, 0, 0));
    expect(stampMs("2026-11-01_100000_snap")).toBe(Date.UTC(2026, 10, 1, 10, 0, 0));
    expect(stampMs("nope")).toBeNull();
  });
  it("says how long ago, in the app's language", () => {
    expect(backupAgo("2026-11-01_100000", now, "en")).toBe("2 hours ago");
    expect(backupAgo("2026-10-31_120000", now, "en")).toBe("yesterday");
    expect(backupAgo("2026-11-01_115950", now, "en")).toBe("this minute");
    expect(backupAgo("bad", now, "en")).toBeNull();
    expect(backupAgo("2026-11-01_100000", now, "de")).toBe("vor 2 Stunden");
  });
  it("keys a game and user", () => {
    expect(backupKey("ppsa01650", 0x10000001)).toBe("PPSA01650:10000001");
    expect(backupKey("PPSA01650", -1)).toBe("PPSA01650:ffffffff");
  });
});

describe("the last check that found nothing new (#1187)", () => {
  it("a network-share check after the last backup is shown; the backup's own check is not", () => {
    expect(shareCheckedNothingNew({ last_at: 1000, last_check_at: 5000 })).toBe(5000);
    expect(shareCheckedNothingNew({ last_at: 0, last_check_at: 5000 })).toBe(5000);
    expect(shareCheckedNothingNew({ last_at: 5000, last_check_at: 5000 })).toBeNull();
    expect(shareCheckedNothingNew({ last_at: 0, last_check_at: 0 })).toBeNull();
    expect(shareCheckedNothingNew({ last_at: 0 })).toBeNull();
    expect(shareCheckedNothingNew(null)).toBeNull();
  });

  it("a backup-folder round with nothing copied, failed or wrong", () => {
    const st = { last_at: 5000, backed_up: 0, failed: 0, last_error: null };
    expect(roundFoundNothingNew(st)).toBe(true);
    expect(roundFoundNothingNew({ ...st, backed_up: 2 })).toBe(false);
    expect(roundFoundNothingNew({ ...st, failed: 1 })).toBe(false);
    expect(roundFoundNothingNew({ ...st, last_error: "the PS5 is not answering" })).toBe(false);
    expect(roundFoundNothingNew({ ...st, last_at: 0 })).toBe(false);
    expect(roundFoundNothingNew(null)).toBe(false);
  });
});
