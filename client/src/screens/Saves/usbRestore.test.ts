// Restoring USB backups after a factory reset: the backup was made by a user (and account) this
// console no longer has, and the same person now signs in as a new user with no saves.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type { ProfileUser, SaveEntry } from "../../api/ps5";
import type { Translator } from "../../state/lang";
import {
  holdsBackupZip,
  latestUsbBackup,
  listUsbBackups,
  newSavePath,
  parseUsbUserDir,
  usbBackupOwner,
  usbRestoreTargets,
  userHex,
} from "./saveUsers";
import { UsbBackupRow, usbOwnerLabel, usbStampLabel } from "./UsbBackupsDialog";

const tr = ((key: string, vars?: Record<string, string | number> | string, fallback?: string) => {
  const text = typeof vars === "string" ? vars : (fallback ?? key);
  const v = typeof vars === "object" ? vars : {};
  return text.replace(/\{(\w+)\}/g, (_, k: string) => String(v[k] ?? `{${k}}`));
}) as Translator;

// Before the reset: Alice was user 1e24b13c. After it she is 150c71a1, with a new account.
const OLD = 0x1e24b13c;
const NEW = 0x150c71a1;
const afterReset: ProfileUser[] = [{ uid: NEW, uid_hex: "0x150C71A1", username: "Alice" }];

// `<base>/` on the USB drive, as Save to USB left it before the reset.
const drive: Record<string, string[]> = {
  "": ["PPSA01650", "CUSA00419", "notes", "System Volume Information"],
  PPSA01650: ["Alice-1e24b13c", "2025-12-01_080000"],
  "PPSA01650/Alice-1e24b13c": ["2026-10-01_101500", "2026-11-20_220000", "junk"],
  CUSA00419: ["1e24b13c"],
  "CUSA00419/1e24b13c": ["2026-09-09_090909"],
};
const listDir = async (rel: string) => drive[rel] ?? [];
const whole = async () => true;

const save = (user_id: number, title_id: string, kind: SaveEntry["kind"] = "ps5"): SaveEntry => ({
  title_id,
  user_id,
  path: `/user/home/${userHex(user_id)}/savedata_prospero/${title_id}`,
  size: 1,
  mtime: 1,
  kind,
});

describe("USB backups after a factory reset", () => {
  it("the old lookup finds nothing for the new user (why Restore from USB said nothing)", async () => {
    const title = async (rel: string) => drive[rel ? `PPSA01650/${rel}` : "PPSA01650"] ?? [];
    expect(await latestUsbBackup(title, NEW, false, whole)).toBeNull();
    // Still found for the user who made it.
    expect(await latestUsbBackup(title, OLD, false, whole)).toBe("Alice-1e24b13c/2026-11-20_220000");
  });

  it("lists every backup of every game, whoever's, newest first within a game", async () => {
    const all = await listUsbBackups(listDir);
    expect(all.map((b) => `${b.titleId}/${b.rel}`)).toEqual([
      "CUSA00419/1e24b13c/2026-09-09_090909",
      "PPSA01650/Alice-1e24b13c/2026-11-20_220000",
      "PPSA01650/Alice-1e24b13c/2026-10-01_101500",
      "PPSA01650/2025-12-01_080000",
    ]);
    expect(all[1]).toMatchObject({ ownerHex: "1e24b13c", ownerName: "Alice", stamp: "2026-11-20_220000" });
    expect(all[0]).toMatchObject({ ownerHex: "1e24b13c", ownerName: null });
    // One made before backups had a folder per user: nobody known.
    expect(all[3]).toMatchObject({ ownerHex: null, ownerName: null });
  });

  it("tells a backup that was cut short by its folder: no zip, or an empty one", () => {
    const zip = (over = {}) => ({ name: "PPSA01650.zip", kind: "file", size: 9, ...over });
    const other = { name: "PPSA01650.openable.zip", kind: "file", size: 9 };
    expect(holdsBackupZip([other, zip()], "PPSA01650")).toBe(true);
    expect(holdsBackupZip([], "PPSA01650")).toBe(false);
    expect(holdsBackupZip([other], "PPSA01650")).toBe(false);
    expect(holdsBackupZip([zip({ size: 0 })], "PPSA01650")).toBe(false);
    expect(holdsBackupZip([zip({ kind: "dir" })], "PPSA01650")).toBe(false);
  });

  it("says so on the backup that was picked and holds no save, and offers it no more", async () => {
    const [b] = await listUsbBackups(listDir);
    const row = (cutShort: boolean) =>
      renderToStaticMarkup(
        createElement(UsbBackupRow, {
          b, users: afterReset, gameName: (id: string) => id, cutShort, checking: false, disabled: false, onPick: () => {},
        }),
      );
    expect(row(false)).not.toContain("cut short");
    expect(row(false)).not.toMatch(/<button[^>]* disabled=""/);
    expect(row(true)).toContain("cut short");
    expect(row(true)).toMatch(/<button[^>]* disabled=""/);
  });

  it("limits the search to one game", async () => {
    const one = await listUsbBackups(listDir, "PPSA01650");
    expect(one).toHaveLength(3);
    expect(one.every((b) => b.titleId === "PPSA01650")).toBe(true);
  });

  it("says a backup of a user this console no longer has is from another account", async () => {
    const [, alice, , legacy] = await listUsbBackups(listDir);
    expect(usbBackupOwner(alice, afterReset)).toEqual({ kind: "other", hex: "1e24b13c", name: "Alice" });
    expect(usbOwnerLabel(alice, afterReset, tr)).toBe("From another account (Alice, 1e24b13c)");
    expect(usbBackupOwner(legacy, afterReset)).toEqual({ kind: "unknown" });
    expect(usbOwnerLabel(legacy, afterReset, tr)).toBe("Owner not known");
    // On the console that still has the user, it is theirs.
    const before: ProfileUser[] = [{ uid: OLD, uid_hex: "0x1E24B13C", username: "Alice" }];
    expect(usbBackupOwner(alice, before)).toEqual({ kind: "here", uid: OLD, name: "Alice" });
    expect(usbOwnerLabel(alice, before, tr)).toBe("Alice");
  });

  it("offers every user here as a target, the new one with no save of the game too", () => {
    expect(usbRestoreTargets(afterReset, [], "PPSA01650")).toEqual([{ uid: NEW, name: "Alice", save: null }]);
    const theirs = save(NEW, "PPSA01650");
    const other = save(0x22, "PPSA01650");
    const targets = usbRestoreTargets(afterReset, [save(NEW, "PPSA09999"), other, theirs], "ppsa01650");
    expect(targets.map((t) => [userHex(t.uid), t.save?.path ?? null])).toEqual([
      ["150c71a1", theirs.path],
      ["00000022", other.path],
    ]);
    // Not offered: the console's own user 0, and the emulators' saves' users.
    expect(usbRestoreTargets([], [save(0, "PPSA01650"), save(5, "PPSA01650", "switch")], "PPSA01650")).toEqual([]);
  });

  it("puts a new user's save where the console keeps that kind", () => {
    expect(newSavePath(NEW, "PPSA01650")).toBe("/user/home/150c71a1/savedata_prospero/PPSA01650");
    expect(newSavePath(NEW, "CUSA00419")).toBe("/user/home/150c71a1/savedata/CUSA00419");
  });

  it("reads a user folder's name and id", () => {
    expect(parseUsbUserDir("Alice-1e24b13c")).toEqual({ hex: "1e24b13c", name: "Alice" });
    expect(parseUsbUserDir("Ann-Marie-1E24B13C")).toEqual({ hex: "1e24b13c", name: "Ann-Marie" });
    expect(parseUsbUserDir("1e24b13c")).toEqual({ hex: "1e24b13c", name: null });
    expect(parseUsbUserDir("2026-10-01_101500")).toBeNull();
    expect(parseUsbUserDir("notes")).toBeNull();
  });

  it("shows a stamp as a date and time", () => {
    expect(usbStampLabel("2026-11-20_220000")).toBe("2026-11-20 22:00:00");
    expect(usbStampLabel("odd")).toBe("odd");
  });
});
